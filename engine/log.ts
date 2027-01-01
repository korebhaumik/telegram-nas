/** Logs go to stderr, so the output of offline commands stays machine-readable. */
const redact = (message: string): string =>
  message.replace(/([?&]access_token=)[^&\s"]+/g, "$1[redacted]").replace(/\/bot[0-9]+:[A-Za-z0-9_-]+\//g, "/bot[redacted]/");

const write = (level: string) => (message: string): void => {
  process.stderr.write(`${new Date().toISOString()} [${level}] ${redact(message)}\n`);
};

export const log = { info: write("INFO"), warn: write("WARNING"), error: write("ERROR") };
