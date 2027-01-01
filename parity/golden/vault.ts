/** Reads the sample vaults in this folder and starts an engine on a copy of one. */
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Document, FakeTelegram } from "../fake-telegram";
import { Engine, type Settings } from "../harness";

export interface Sample {
  path: string;
  size: number;
  sha256: string;
}

export interface Golden {
  /** The commit of the engine that wrote this vault. */
  engine: string;
  /** What an engine needs to open it, besides the Telegram settings. */
  settings: Settings;
  salt: string;
  folders: string[];
  files: Sample[];
  /** A trashed file, with the path it had before. */
  trashed: Sample;
  /** Message ID of the encrypted backup, which holds everything above. */
  backup: number;
  documents: Omit<Document, "bytes">[];
}

export const GOLDEN = import.meta.dir;
export const names = readdirSync(GOLDEN, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

export function golden(name: string): Golden {
  return JSON.parse(readFileSync(join(GOLDEN, name, "vault.json"), "utf8")) as Golden;
}

export function documents(name: string): Document[] {
  return golden(name).documents.map((item) => ({ ...item, bytes: new Uint8Array(readFileSync(join(GOLDEN, name, "documents", `${item.messageId}.bin`))) }));
}

/** An engine that is not running yet, on a copy of the vault, with its blobs in the fake channel. */
export function open(name: string, telegram: FakeTelegram, settings: Settings = {}): Engine {
  telegram.load(documents(name));
  const engine = new Engine({ ...telegram.settings, ...golden(name).settings, ...settings });
  mkdirSync(join(engine.root, "vault"), { recursive: true });
  copyFileSync(join(GOLDEN, name, "vault.sqlite"), join(engine.root, "vault/vault.db"));
  return engine;
}
