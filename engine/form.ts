/** Reads an upload form as it arrives, straight to disk. */
import busboy from "busboy";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { VaultError } from "./errors";
import { type Exchange, InvalidRequest } from "./http";
import { Spool } from "./spool";

export interface UploadForm extends AsyncDisposable {
  file: Spool;
  name: string;
  type: string;
  fields: Map<string, string>;
}

/** Resolves once the whole form has arrived. If it breaks off, this throws and nothing is kept. */
export async function readUploadForm(exchange: Exchange): Promise<UploadForm> {
  let form: busboy.Busboy;
  try {
    // Names stay as sent, so a bad one is refused and not quietly changed.
    form = busboy({ headers: exchange.request.headers, preservePath: true, defParamCharset: "utf8", limits: { fields: 20, fieldSize: 64 * 1024, files: 20 } });
  } catch {
    throw new InvalidRequest(["body", "file"], "Field required");
  }
  const fields = new Map<string, string>(), failure = Promise.withResolvers<never>();
  failure.promise.catch(() => {});
  let received: { spool: Promise<Spool>; name: string; type: string } | null = null;
  form.on("field", (name, value) => fields.set(name, value));
  form.on("file", (field, stream: Readable, { filename, mimeType }) => {
    stream.on("error", () => {}); // The form reports it too.
    if (field !== "file" || received) return void stream.resume();
    const spool = Spool.from(stream);
    spool.catch(failure.reject);
    received = { spool, name: filename || "untitled", type: mimeType || "application/octet-stream" };
  });
  form.on("error", () => failure.reject(new VaultError("There was an error parsing the body", 400)));
  const closed = once(form, "close");
  closed.catch(() => {});

  const result = () => received as { spool: Promise<Spool>; name: string; type: string } | null;
  try {
    for await (const piece of exchange.body()) if (!form.write(piece)) await Promise.race([once(form, "drain"), failure.promise]);
    form.end();
    await Promise.race([closed, failure.promise]);
    const found = result();
    if (!found) throw new InvalidRequest(["body", "file"], "Field required");
    const file = await found.spool;
    return { file, name: found.name, type: found.type, fields, [Symbol.asyncDispose]: () => file[Symbol.asyncDispose]() };
  } catch (error) {
    form.destroy();
    await result()?.spool.then((spool) => spool[Symbol.asyncDispose](), () => {});
    throw error;
  }
}
