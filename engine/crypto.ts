/** Key derivation, key wrapping and the password check, byte for byte as the Python engine does them. */
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";

export const TAG_BYTES = 16, NONCE_BYTES = 12;
const KEY_CHECK = Buffer.from("telegram-nas-vault-key-check-v1");
/** The password check and backups always use this, whatever the vault's own setting is. */
export const CHECK_ITERATIONS = 100_000;

export type Mode = "aes_256" | "aes_128" | "none";
export type Bytes = Uint8Array;

export function normalizeMode(value: string): Mode {
  const mode = value.toLowerCase().trim();
  if (["aes_128", "128", "fast", "low_cpu", "lightweight"].includes(mode)) return "aes_128";
  if (["none", "disabled", "plain", "plaintext", "off", "no_enc"].includes(mode)) return "none";
  return "aes_256";
}

const algorithm = (key: Bytes) => (key.length === 16 ? "aes-128-gcm" : "aes-256-gcm");

/** AES-GCM. The stored form is the ciphertext followed by its tag; joining them here would copy every upload once more. */
export function sealParts(key: Bytes, nonce: Bytes, plain: Bytes, associated?: Bytes): { body: Bytes; tag: Bytes } {
  const cipher = createCipheriv(algorithm(key), key, nonce);
  if (associated) cipher.setAAD(associated);
  const body = cipher.update(plain);
  cipher.final(); // GCM has no padding, so this adds nothing.
  return { body, tag: cipher.getAuthTag() };
}

export function seal(key: Bytes, nonce: Bytes, plain: Bytes, associated?: Bytes): Buffer {
  const { body, tag } = sealParts(key, nonce, plain, associated);
  return Buffer.concat([body, tag]);
}

/** Throws unless the tag matches, before any plaintext is returned. */
export function open(key: Bytes, nonce: Bytes, sealed: Bytes, associated?: Bytes): Buffer {
  if (sealed.length < TAG_BYTES) throw new Error("Sealed data is too short");
  const decipher = createDecipheriv(algorithm(key), key, nonce, { authTagLength: TAG_BYTES });
  if (associated) decipher.setAAD(associated);
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
  const plain = decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES));
  decipher.final();
  return plain;
}

/** Strict, unlike Buffer.from(text, "hex"), which silently stops at the first bad character. */
export function fromHex(text: string): Buffer {
  const compact = text.replace(/\s+/g, "");
  if (compact.length % 2 || /[^0-9a-f]/i.test(compact)) throw new Error("Invalid hexadecimal value");
  return Buffer.from(compact, "hex");
}

export function parseSalt(text: string): Buffer {
  const salt = fromHex(text);
  if (salt.length !== 16) throw new Error("Vault salt must contain exactly 16 bytes");
  return salt;
}

const isZero = (bytes: Bytes) => bytes.every((byte) => byte === 0);

export class VaultKeys {
  readonly mode: Mode;
  readonly iterations: number;
  private readonly master: Bytes;

  constructor(private readonly password: string, readonly salt: Bytes, mode: string, iterations: number | null = null) {
    if (!password) throw new Error("Master password must not be empty");
    if (salt.length !== 16) throw new Error("Vault salt must contain exactly 16 bytes");
    this.mode = normalizeMode(mode);
    this.iterations = iterations ?? { aes_256: 100_000, aes_128: 2_000, none: 1 }[this.mode];
    this.master = this.mode === "none" ? new Uint8Array(16) : this.derive(this.iterations, this.mode === "aes_128" ? 16 : 32);
  }

  get saltHex(): string {
    return Buffer.from(this.salt).toString("hex");
  }

  /** The pinned string in system_metadata. Python compares it as text, so the spacing matters. */
  get parameters(): string {
    return `{"iterations": ${this.iterations}, "mode": "${this.mode}", "salt": "${this.saltHex}"}`;
  }

  /** The same password under another salt, as a backup may need. */
  withParameters(salt: Bytes, mode: Mode, iterations: number): VaultKeys {
    return new VaultKeys(this.password, salt, mode, iterations);
  }

  derive(iterations: number, length = 32, salt = this.salt): Buffer {
    return pbkdf2Sync(Buffer.from(this.password, "utf8"), salt, iterations, length, "sha256");
  }

  /** An empty key means the file is stored as plaintext. */
  newFileKey(): Bytes {
    return this.mode === "none" ? new Uint8Array(0) : randomBytes(this.mode === "aes_128" ? 16 : 32);
  }

  wrap(fileKey: Bytes): { wrapped: Bytes; iv: Bytes } {
    if (!fileKey.length || this.mode === "none") return { wrapped: new Uint8Array(0), iv: new Uint8Array(NONCE_BYTES) };
    const iv = randomBytes(NONCE_BYTES);
    return { wrapped: seal(this.master, iv, fileKey), iv };
  }

  unwrap(wrapped: Bytes, iv: Bytes): Bytes {
    if (!wrapped.length && iv.length === NONCE_BYTES && isZero(iv)) return new Uint8Array(0);
    return open(this.master, iv, wrapped);
  }

  makeCheck(): string {
    const iv = randomBytes(NONCE_BYTES);
    return `v2:${Buffer.concat([iv, seal(this.derive(CHECK_ITERATIONS), iv, KEY_CHECK)]).toString("hex")}`;
  }

  /** Throws unless this password made the check. */
  verifyCheck(value: string): void {
    let plain: Bytes;
    if (value.startsWith("v2:")) {
      const payload = fromHex(value.slice(3));
      plain = open(this.derive(CHECK_ITERATIONS), payload.subarray(0, NONCE_BYTES), payload.subarray(NONCE_BYTES));
    } else plain = this.openSelfContained(fromHex(value));
    if (!KEY_CHECK.equals(plain)) throw new Error("Invalid vault password check");
  }

  /** The first backups and password checks: nonce, ciphertext, tag. An all-zero nonce marks plaintext. */
  openSelfContained(payload: Bytes): Bytes {
    if (payload.length < NONCE_BYTES + TAG_BYTES) throw new Error("Payload is too short to be valid ciphertext");
    const iv = payload.subarray(0, NONCE_BYTES);
    if (!isZero(iv)) return open(this.master, iv, payload.subarray(NONCE_BYTES));
    if (this.mode !== "none") throw new Error("Unauthenticated plaintext payload rejected");
    return payload.subarray(NONCE_BYTES + TAG_BYTES);
  }
}
