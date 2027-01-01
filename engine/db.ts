/**
 * The vault's SQLite file. The tables are those of the Python engine, which must stay able to reopen the
 * vault, so nothing here may change them beyond the additive columns Python adds itself.
 *
 * bun:sqlite is synchronous: a transaction can't be interleaved as long as nothing awaits inside it.
 */
import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseSalt, VaultKeys } from "./crypto";
import { StartupError } from "./errors";
import type { Settings } from "./settings";

const TABLES: Record<string, string[]> = {
  file_nodes: [
    `CREATE TABLE file_nodes ( id INTEGER NOT NULL, parent_id INTEGER, name VARCHAR(255) NOT NULL, path VARCHAR(1024) NOT NULL, is_directory BOOLEAN NOT NULL, size BIGINT NOT NULL, chunks_count INTEGER NOT NULL, mime_type VARCHAR(128) NOT NULL, sha256_hash VARCHAR(64), encrypted_cek BLOB, cek_iv BLOB, revision INTEGER NOT NULL, original_path VARCHAR(1024), trash_origin VARCHAR(64), is_trash BOOLEAN NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY (id), FOREIGN KEY(parent_id) REFERENCES file_nodes (id) ON DELETE CASCADE )`,
    `CREATE UNIQUE INDEX ix_file_nodes_path ON file_nodes (path)`,
    `CREATE INDEX ix_file_nodes_parent_id ON file_nodes (parent_id)`,
    `CREATE INDEX ix_file_nodes_trash_origin ON file_nodes (trash_origin)`,
    `CREATE INDEX ix_file_nodes_is_trash ON file_nodes (is_trash)`,
  ],
  upload_jobs: [
    `CREATE TABLE upload_jobs ( id VARCHAR(64) NOT NULL, target_path VARCHAR(1024) NOT NULL, expected_parent_id INTEGER, expected_node_id INTEGER, expected_revision INTEGER, encrypted_cek BLOB NOT NULL, cek_iv BLOB NOT NULL, mime_type VARCHAR(128) NOT NULL, status VARCHAR(32) NOT NULL, manifest TEXT NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY (id) )`,
  ],
  remote_cleanup: [
    `CREATE TABLE remote_cleanup ( id INTEGER NOT NULL, tg_file_id VARCHAR(256) NOT NULL, tg_message_id INTEGER, attempts INTEGER NOT NULL, last_error TEXT, next_attempt_at DATETIME, PRIMARY KEY (id), UNIQUE (tg_file_id) )`,
  ],
  read_leases: [
    `CREATE TABLE read_leases ( id VARCHAR(64) NOT NULL, blobs TEXT NOT NULL, expires_at DATETIME NOT NULL, PRIMARY KEY (id) )`,
    `CREATE INDEX ix_read_leases_expires_at ON read_leases (expires_at)`,
  ],
  backup_references: [
    `CREATE TABLE backup_references ( snapshot_id VARCHAR(64) NOT NULL, tg_file_id VARCHAR(256) NOT NULL, tg_message_id INTEGER, PRIMARY KEY (snapshot_id, tg_file_id) )`,
    `CREATE INDEX ix_backup_references_tg_file_id ON backup_references (tg_file_id)`,
  ],
  sync_entries: [
    `CREATE TABLE sync_entries ( path VARCHAR(1024) NOT NULL, sha256_hash VARCHAR(64) NOT NULL, node_id INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (path) )`,
  ],
  system_metadata: [
    `CREATE TABLE system_metadata ( "key" VARCHAR(64) NOT NULL, value TEXT NOT NULL, updated_at DATETIME NOT NULL, PRIMARY KEY ("key") )`,
  ],
  file_chunks: [
    `CREATE TABLE file_chunks ( id INTEGER NOT NULL, node_id INTEGER NOT NULL, chunk_index INTEGER NOT NULL, tg_file_id VARCHAR(256), tg_message_id INTEGER, plaintext_size INTEGER NOT NULL, encrypted_size INTEGER NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL, sha256_hash VARCHAR(64) NOT NULL, format_version INTEGER DEFAULT 1 NOT NULL, PRIMARY KEY (id), FOREIGN KEY(node_id) REFERENCES file_nodes (id) ON DELETE CASCADE )`,
    `CREATE UNIQUE INDEX idx_node_chunk ON file_chunks (node_id, chunk_index)`,
    `CREATE INDEX ix_file_chunks_node_id ON file_chunks (node_id)`,
  ],
};

/** Columns that newer Python versions added. New ones may only be added, with a default. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["file_nodes", "revision", "INTEGER NOT NULL DEFAULT 0"],
  ["file_nodes", "chunks_count", "INTEGER NOT NULL DEFAULT 0"],
  ["file_nodes", "original_path", "VARCHAR(1024)"],
  ["file_nodes", "trash_origin", "VARCHAR(64)"],
  ["upload_jobs", "expected_parent_id", "INTEGER"],
  ["file_chunks", "format_version", "INTEGER NOT NULL DEFAULT 1"],
  ["remote_cleanup", "next_attempt_at", "DATETIME"],
];

/** Python stores UTC as text with microseconds, and both engines compare it as text. */
export const timestamp = (at: number = Date.now()): string => `${new Date(at).toISOString().slice(0, -1).replace("T", " ")}000`;

type Row = Record<string, unknown>;

export class Store {
  private constructor(private readonly database: Database) {}

  static open(path: string): Store {
    const database = new Database(path, { create: true, readwrite: true, strict: true });
    for (const pragma of ["foreign_keys=ON", "busy_timeout=10000", "journal_mode=WAL", "synchronous=FULL"]) database.run(`PRAGMA ${pragma}`);
    // macOS keeps the write-ahead log after a clean close unless told otherwise.
    database.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
    return new Store(database);
  }

  get<T = Row>(sql: string, ...values: SQLQueryBindings[]): T | null {
    return this.database.query<T, SQLQueryBindings[]>(sql).get(...values);
  }

  all<T = Row>(sql: string, ...values: SQLQueryBindings[]): T[] {
    return this.database.query<T, SQLQueryBindings[]>(sql).all(...values);
  }

  /** Returns how many rows changed. */
  run(sql: string, ...values: SQLQueryBindings[]): number {
    return this.database.query(sql).run(...values).changes;
  }

  insert(table: string, row: Record<string, SQLQueryBindings>): void {
    const names = Object.keys(row);
    this.run(`INSERT INTO ${table} (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...Object.values(row));
  }

  /** All or nothing. `work` must not be async: another request would end up inside this transaction. */
  transaction<T>(work: () => T extends Promise<unknown> ? never : T): T {
    return this.database.transaction(work as () => T).immediate();
  }

  metadata(key: string): string | null {
    return this.get<{ value: string }>('SELECT value FROM system_metadata WHERE "key" = ?', key)?.value ?? null;
  }

  setMetadata(key: string, value: string): void {
    this.run('INSERT INTO system_metadata ("key", value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT ("key") DO UPDATE SET value = ?2, updated_at = ?3 WHERE value <> ?2', key, value, timestamp());
  }

  hasTable(name: string): boolean {
    return this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== null;
  }

  /** IDs are never reused, not even after a deletion: links and caches may still hold the old one. */
  nextNodeId(): number {
    const highest = this.get<{ id: number | null }>("SELECT max(id) AS id FROM file_nodes")?.id ?? 0;
    const id = Math.max(highest, Number(this.metadata("last_node_id") ?? 0)) + 1;
    this.setMetadata("last_node_id", String(id));
    return id;
  }

  createTables(): void {
    this.transaction(() => {
      for (const [name, statements] of Object.entries(TABLES)) if (!this.hasTable(name)) for (const sql of statements) this.database.run(sql);
      for (const [table, column, type] of ADDED_COLUMNS) {
        if (!this.get("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column)) this.database.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    });
  }

  close(): void {
    this.database.close(true);
  }
}

/** Writes the salt next to the database. The copy inside the database decides if the two differ. */
export function mirrorSalt(vaultDir: string, salt: Uint8Array): void {
  const temporary = join(vaultDir, `.salt-${crypto.randomUUID()}`);
  try {
    const file = openSync(temporary, "w", 0o600);
    writeSync(file, Buffer.from(salt).toString("hex"));
    fsyncSync(file);
    closeSync(file);
    renameSync(temporary, join(vaultDir, "encryption_salt.hex"));
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The vault's salt: from its database, else from the file beside it, else a new one. */
function findSalt(settings: Settings, store: Store | null): Uint8Array {
  const configured = settings.salt ? parseSalt(settings.salt) : null;
  const recorded = store?.hasTable("system_metadata") ? store.metadata("encryption_salt") : null;
  const stored = recorded === null ? null : parseSalt(recorded);
  if (configured && stored && !configured.equals(stored)) throw new StartupError("NAS_ENCRYPTION_SALT conflicts with durable vault metadata");
  if (configured ?? stored) return (configured ?? stored)!;
  const file = join(settings.vaultDir, "encryption_salt.hex");
  if (existsSync(file)) return parseSalt(readFileSync(file, "utf8"));
  const salt = randomBytes(16);
  mirrorSalt(settings.vaultDir, salt);
  return salt;
}

/** Whether these keys are proven to open the files already in this vault. */
function provenKeys(store: Store | null, keys: VaultKeys): boolean {
  try {
    if (!store?.get("SELECT 1 FROM file_nodes WHERE is_directory = 0 LIMIT 1")) return false;
    const check = store.metadata("key_check");
    if (check) return keys.verifyCheck(check), true;
    const files = store.all<{ key: Uint8Array; iv: Uint8Array }>("SELECT encrypted_cek AS key, cek_iv AS iv FROM file_nodes WHERE is_directory = 0 AND length(encrypted_cek) > 0");
    for (const { key, iv } of files) keys.unwrap(key, iv);
    return files.length > 0;
  } catch {
    return false;
  }
}

const identityOf = ({ telegram }: Settings): string => `{"bot_id": ${telegram.botId === null ? "null" : `"${telegram.botId}"`}, "channel_id": "${telegram.channelId}"}`;
export const storageIdentity = identityOf;

/** JavaScript rounds larger integers, and a rounded ID would point at another file. */
function refuseUnsafeIntegers(store: Store): void {
  for (const [table, columns] of [["file_nodes", ["id", "parent_id", "size", "revision"]], ["file_chunks", ["id", "node_id", "tg_message_id", "encrypted_size"]], ["remote_cleanup", ["tg_message_id"]], ["backup_references", ["tg_message_id"]]] as const) {
    for (const column of columns) {
      if (store.get(`SELECT 1 FROM ${table} WHERE ${column} > ${Number.MAX_SAFE_INTEGER} LIMIT 1`)) throw new StartupError(`${table}.${column} holds a number that is too large for this engine`);
    }
  }
  const last = store.metadata("last_node_id");
  if (last !== null && !Number.isSafeInteger(Number(last))) throw new StartupError("last_node_id is not usable by this engine");
}

export interface Vault {
  store: Store;
  keys: VaultKeys;
}

export class VaultFile {
  private store: Store | null;
  readonly keys: VaultKeys;

  /** Call this with the vault lock held. It changes nothing in an existing vault. */
  constructor(private readonly settings: Settings) {
    mkdirSync(settings.vaultDir, { recursive: true });
    this.store = existsSync(settings.database) ? Store.open(settings.database) : null;
    try {
      this.keys = new VaultKeys(settings.masterPassword, findSalt(settings, this.store), settings.encryptionMode, settings.kdfIterations);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** For a weak password, which only an existing vault may keep. */
  unlocks(): boolean {
    return provenKeys(this.store, this.keys);
  }

  close(): void {
    this.store?.close();
    this.store = null;
  }

  /** Adds missing tables and folders, then refuses a vault that these settings don't belong to. */
  initialize({ validate = true } = {}): Vault {
    const { settings, keys } = this;
    const store = (this.store ??= Store.open(settings.database));
    store.createTables();
    refuseUnsafeIntegers(store);
    store.transaction(() => {
      const folder = (path: string, name: string, parent: number | null): number => {
        const found = store.get<{ id: number }>("SELECT id FROM file_nodes WHERE path = ?", path);
        if (found) return found.id;
        const id = store.nextNodeId(), now = timestamp();
        store.insert("file_nodes", {
          id, parent_id: parent, name, path, is_directory: 1, size: 0, chunks_count: 0, mime_type: "inode/directory", revision: 0, is_trash: 0, created_at: now, updated_at: now,
        });
        return id;
      };
      folder("/Inbox", "Inbox", folder("/", "", null));
      store.setMetadata("encryption_salt", keys.saltHex);
      if (validate) this.pin(store);
    });
    return { store, keys };
  }

  /** Compares the facts that must never change, and records them the first time. */
  private pin(store: Store): void {
    const { settings, keys } = this, { telegram } = settings;
    const parameters = store.metadata("crypto_parameters");
    if (parameters !== null && parameters !== keys.parameters) {
      throw new StartupError("Vault cryptographic parameters changed. Restore the original salt/mode/KDF settings; do not overwrite the vault.");
    }
    store.setMetadata("crypto_parameters", keys.parameters);

    const identity = identityOf(settings), bound = store.metadata("storage_identity");
    const hasRemote = store.get(`SELECT 1 WHERE EXISTS (SELECT 1 FROM file_chunks) OR EXISTS (SELECT 1 FROM backup_references) OR EXISTS (SELECT 1 FROM remote_cleanup)
      OR EXISTS (SELECT 1 FROM upload_jobs WHERE status <> 'complete' AND manifest <> '[]')`) !== null;
    if (hasRemote && telegram.botId === null) throw new StartupError("Configure the original Telegram bot token before binding this vault");
    if (hasRemote && bound !== null && bound !== identity) {
      throw new StartupError("Telegram bot/channel identity changed; restore original configuration to avoid deleting unrelated channel messages");
    }
    if (hasRemote && bound === null && !telegram.mock && !telegram.identityConfirmed) {
      throw new StartupError("Verify the original bot and channel for this legacy vault, then set CONFIRM_LEGACY_STORAGE_IDENTITY=true for the upgrade");
    }
    store.setMetadata("storage_identity", identity);

    const check = store.metadata("key_check");
    try {
      if (check !== null) keys.verifyCheck(check);
      else {
        const sample = store.get<{ key: Uint8Array; iv: Uint8Array }>("SELECT encrypted_cek AS key, cek_iv AS iv FROM file_nodes WHERE length(encrypted_cek) > 0 LIMIT 1");
        if (sample) keys.unwrap(sample.key, sample.iv);
      }
    } catch {
      throw new StartupError(check !== null ? "NAS_MASTER_PASSWORD does not unlock this vault" : "NAS_MASTER_PASSWORD does not unlock existing files");
    }
    if (!check?.startsWith("v2:")) store.setMetadata("key_check", keys.makeCheck());
  }
}
