/** The folder watcher: a one-way copy that never overwrites or deletes what was changed in the vault. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "../client";
import { Engine } from "../harness";
import { fixedInPort } from "../known-bugs";

/** An engine that watches a folder holding `files`. */
async function setup(files: Record<string, string>) {
  const engine = new Engine({ WATCHER_ENABLED: "true" }), folder = join(engine.root, "sync"), client = new Client(engine);
  const write = (path: string, content: string) => {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), content);
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  await engine.start();
  const names = (path: string) => client.names(path).catch((): string[] => []);
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (const deadline = Date.now() + 20_000; !(await check()); await Bun.sleep(100)) if (Date.now() > deadline) throw new Error(`Timed out: ${what}\n${engine.logs}`);
  };
  const content = async (path: string) => {
    const at = path.lastIndexOf("/"), { body } = await client.request("GET", `/api/files?path=${path.slice(0, at) || "/"}`);
    const node = body.items?.find((item: { name: string }) => item.name === path.slice(at + 1));
    return node ? client.text(node) : null;
  };
  /** Waits for one more complete scan, which a new file proves. */
  const scanned = async () => {
    for (let round = 0; round < 2; round++) {
      const marker = `marker-${crypto.randomUUID()}`;
      write(marker, "");
      await until(marker, async () => (await names("/")).includes(marker));
    }
  };
  return { engine, client, folder, write, names, until, content, scanned, [Symbol.asyncDispose]: () => engine[Symbol.asyncDispose]() };
}

describe.concurrent("the folder watcher", () => {
  test("copies what is there, what changes, and what goes", async () => {
    await using env = await setup({ "a.txt": "one", "Docs/deep/b.txt": "two", ".hidden": "x", ".git/config": "x" });
    const { folder, write, until, content, client, names, engine } = env;
    symlinkSync("/etc/hosts", join(folder, "link"));
    await until("the first copy", async () => (await content("/a.txt")) === "one" && (await content("/Docs/deep/b.txt")) === "two");
    expect(await names("/")).toEqual(["Docs", "Inbox", "a.txt"]);

    write("a.txt", "one, edited");
    await until("an edit", async () => (await content("/a.txt")) === "one, edited");
    await engine.stop(); // Changes made while the engine is off count too.
    write("c.txt", "three");
    rmSync(join(folder, "Docs/deep/b.txt"));
    await engine.start();
    await until("a deletion", async () => (await content("/c.txt")) === "three" && (await names("/Docs/deep")).length === 0);
    expect((await client.trash()).map((node) => node.name)).toEqual(["b.txt"]);
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("one, edited");
    await engine.stop();
    expect(await engine.audit()).toEqual([]);
  }, 90_000);

  test("leaves alone what was changed in the vault", async () => {
    await using env = await setup({ edited: "local", removed: "local", deleted: "local" });
    const { client, folder, write, until, content, scanned, names } = env;
    await until("the first copy", async () => (await names("/")).length === 4);
    for (const name of ["edited", "deleted"]) await client.file("/", name, "remote");
    const gone = (await client.ok("GET", "/api/files?path=/")).items.find((item: { name: string }) => item.name === "removed");
    await client.ok("DELETE", `/api/files/${gone.id}`);
    write("edited", "local again");
    rmSync(join(folder, "deleted"));
    await scanned();
    expect([await content("/edited"), await content("/deleted"), await content("/removed")]).toEqual(["remote", "remote", null]);
  }, 90_000);

  // The Python engine takes a folder that disappeared, such as an unplugged drive, for an empty one.
  fixedInPort("keeps everything when the whole folder is missing", async () => {
    await using env = await setup({ "a.txt": "one" });
    const { engine, folder, until, content } = env;
    await until("the first copy", async () => (await content("/a.txt")) === "one");
    renameSync(folder, `${folder}-unplugged`);
    await Bun.sleep(7000); // Longer than one scan.
    expect(await content("/a.txt")).toBe("one");
    renameSync(`${folder}-unplugged`, folder);
    await engine.stop();
  }, 90_000);
});
