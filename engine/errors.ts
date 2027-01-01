/** A failure the user should read. `status` is the HTTP answer; offline commands print the message. */
export class VaultError extends Error {
  constructor(message: string, readonly status = 409, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

/** The engine must not run like this. Nothing in the vault has been changed. */
export class StartupError extends Error {}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
