/** Listing, folders, names, moves, search and trash. Recorded from the Python engine. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, type FileNode } from "../client";
import { Engine } from "../harness";

let engine: Engine, api: Client;
beforeAll(async () => {
  engine = await Engine.start();
  api = new Client(engine);
}, 60_000);
afterAll(() => engine[Symbol.asyncDispose]());

let folders = 0;
/** Tests share an engine, so each works in its own folder. */
const folder = () => api.mkdir(`/test-${++folders}`);
const error = (status: number, detail: string) => ({ status, body: { detail } });
const sortNames = (nodes: FileNode[]) => nodes.map((node) => node.name).sort();

describe("listing", () => {
  test("describes the folder, its ancestors and its items", async () => {
    const top = await folder();
    const sub = await api.mkdir(`${top.path}/sub`);
    const file = await api.file(sub.path, "a.txt", "hello");
    const listing = await api.ok("GET", `/api/files?path=${sub.path}`);
    expect(listing.current).toEqual(sub);
    expect(listing.breadcrumbs).toEqual([
      { id: 1, name: "Root", path: "/" }, { id: top.id, name: top.name, path: top.path }, { id: sub.id, name: "sub", path: sub.path },
    ]);
    expect(listing.items).toEqual([file]);
    expect(await api.ok("GET", `/api/files?parent_id=${sub.id}`)).toEqual(listing);
  });

  test("describes files and folders with these exact fields", async () => {
    const top = await folder();
    const date = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/);
    expect(top).toStrictEqual({
      id: expect.any(Number), parent_id: 1, name: top.name, path: top.path, is_directory: true, size: 0, mime_type: "inode/directory",
      sha256_hash: null, is_trash: false, revision: 0, original_path: null, created_at: date, updated_at: date, chunks_count: 0,
    });
    expect(await api.file(top.path, "a", "hello")).toStrictEqual({
      id: expect.any(Number), parent_id: top.id, name: "a", path: `${top.path}/a`, is_directory: false, size: 5, mime_type: "application/octet-stream",
      sha256_hash: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      is_trash: false, revision: 0, original_path: null, created_at: date, updated_at: date, chunks_count: 1,
    });
  });

  test("sorts folders first, then by character code", async () => {
    const { path } = await folder();
    // U+FF5E sorts before the emoji by code point, but after it by UTF-16 unit.
    for (const name of ["b", "😀", "a", "B", "é", "～"]) await api.file(path, name);
    await api.mkdir(`${path}/z-folder`);
    expect(await api.names(path)).toEqual(["z-folder", "B", "a", "b", "é", "～", "😀"]);
  });

  test("hides operating system files unless asked", async () => {
    const { path } = await folder();
    for (const name of [".DS_Store", "._a", "Thumbs.db", "desktop.ini", ".localized", ".hidden"]) await api.file(path, name);
    expect(await api.names(path)).toEqual([".hidden"]);
    expect(await api.names(path, "&include_hidden=true")).toHaveLength(6);
  });

  test("explains what is wrong with a path", async () => {
    const top = await folder();
    await api.file(top.path, "a");
    expect(await api.request("GET", "/api/files?path=/missing")).toEqual(error(404, "Directory not found"));
    expect(await api.request("GET", "/api/files?parent_id=999999")).toEqual(error(404, "Directory not found"));
    expect(await api.request("GET", `/api/files?path=${top.path}/a`)).toEqual(error(400, "Parent is not a directory"));
    expect(await api.request("GET", "/api/files?path=/a/../b")).toEqual(error(400, "Invalid file or directory name"));
    expect(await api.request("GET", "/api/files?path=/.trash/x")).toEqual(error(400, "Reserved path"));
  });
});

describe("folders and names", () => {
  test("creates missing parents, tidies slashes and is repeatable", async () => {
    const top = await folder();
    const made = await api.mkdir(`/${top.path}//x///y/`);
    expect(made.path).toBe(`${top.path}/x/y`);
    expect(await api.mkdir(`${top.path}/x/y`)).toEqual(made);
    expect(await api.names(top.path)).toEqual(["x"]);
  });

  test.each(["..", ".", "a\\b", "tab\there", "\u007f", "n".repeat(256)])("refuses the name %j", async (name) => {
    const top = await folder();
    const refused = error(400, "Invalid file or directory name");
    expect(await api.request("POST", "/api/files/mkdir", { path: `${top.path}/${name}` })).toEqual(refused);
    expect(await api.request("POST", "/api/files/rename", { node_id: top.id, new_name: name })).toEqual(refused);
  });

  test("counts characters, not UTF-16 units, towards length limits", async () => {
    const { path } = await folder();
    expect((await api.mkdir(`${path}/${"😀".repeat(255)}`)).name).toBe("😀".repeat(255));
    expect((await api.request("POST", "/api/files/mkdir", { path: `${path}/${"😀".repeat(256)}` })).status).toBe(400);
    const deep = (length: number) => `${path}${`/${"😀".repeat(199)}`.repeat(5)}`.concat("/", "😀".repeat(length - [...path].length - 1001));
    expect((await api.request("POST", "/api/files/mkdir", { path: deep(1024) })).status).toBe(200);
    expect(await api.request("POST", "/api/files/mkdir", { path: deep(1025) })).toEqual(error(400, "Path is too long"));
  });

  test("keeps composed and decomposed Unicode names apart", async () => {
    const { path } = await folder();
    await api.file(path, "é".normalize("NFC"), "composed");
    await api.file(path, "é".normalize("NFD"), "decomposed");
    expect(await api.names(path)).toEqual(["é".normalize("NFD"), "é".normalize("NFC")]);
  });
});

describe("rename and move", () => {
  test("moves a whole folder and raises every revision", async () => {
    const top = await folder();
    const from = await api.mkdir(`${top.path}/from`), to = await api.mkdir(`${top.path}/to`);
    const file = await api.file(from.path, "a", "content");
    const { node } = await api.ok("POST", "/api/files/move", { node_id: from.id, target_dir_id: to.id });
    expect(node).toMatchObject({ id: from.id, parent_id: to.id, path: `${to.path}/from`, revision: 1 });
    const { node: renamed } = await api.ok("POST", "/api/files/rename", { node_id: from.id, new_name: "renamed" });
    expect(renamed).toMatchObject({ id: from.id, path: `${to.path}/renamed`, revision: 2 });
    expect((await api.ok("GET", `/api/files?path=${to.path}/renamed`)).items).toEqual([
      { ...file, path: `${to.path}/renamed/a`, revision: 2, updated_at: expect.any(String) },
    ]);
    expect(await api.text(file)).toBe("content");
  });

  test("changes nothing when the name stays the same", async () => {
    const top = await folder();
    expect((await api.ok("POST", "/api/files/rename", { node_id: top.id, new_name: top.name })).node.revision).toBe(0);
  });

  test("does not confuse folders that share a prefix", async () => {
    const top = await folder();
    const one = await api.mkdir(`${top.path}/ab`);
    await api.mkdir(`${top.path}/abc/inner`);
    await api.ok("POST", "/api/files/rename", { node_id: one.id, new_name: "zz" });
    expect(await api.names(top.path)).toEqual(["abc", "zz"]);
    expect(await api.names(`${top.path}/abc`)).toEqual(["inner"]);
  });

  test("refuses collisions, loops, files as folders and Root", async () => {
    const top = await folder();
    const a = await api.mkdir(`${top.path}/a`), inner = await api.mkdir(`${top.path}/a/inner`), file = await api.file(top.path, "f");
    const move = (node_id: number, target_dir_id: number) => api.request("POST", "/api/files/move", { node_id, target_dir_id });
    const rename = (node_id: number, new_name: string) => api.request("POST", "/api/files/rename", { node_id, new_name });
    expect(await rename(a.id, "f")).toEqual(error(409, "Destination already exists"));
    expect(await move(a.id, inner.id)).toEqual(error(400, "Cannot move a directory into itself or a descendant"));
    expect(await move(a.id, file.id)).toEqual(error(400, "Parent is not a directory"));
    expect(await move(a.id, 999999)).toEqual(error(404, "Directory not found"));
    expect(await move(999999, a.id)).toEqual(error(404, "Item not found"));
    expect(await move(1, a.id)).toEqual(error(403, "Cannot move Root or a trashed item"));
    expect(await rename(1, "x")).toEqual(error(400, "Cannot rename item"));
    expect(await rename(999999, "x")).toEqual(error(400, "Cannot rename item"));
    expect(await api.names(top.path)).toEqual(["a", "f"]);
  });
});

describe("search", () => {
  const search = async (q: string, extra = ""): Promise<string[]> =>
    (await api.ok("GET", `/api/files/search?q=${encodeURIComponent(q)}${extra}`)).results.map((node: FileNode) => node.name);

  test("matches part of a name literally and trims the query", async () => {
    const { path } = await folder();
    for (const name of ["srch-100%", "srch-1000", "srch_x", "srchyx"]) await api.file(path, name);
    await api.mkdir(`${path}/srch-folder`);
    expect(await search("  SRCH-  ")).toEqual(["srch-folder", "srch-100%", "srch-1000"]);
    expect(await search("srch-100%")).toEqual(["srch-100%"]);
    expect(await search("srch_")).toEqual(["srch_x"]);
  });

  test("ignores case for English letters only", async () => {
    const { path } = await folder();
    await api.file(path, "CASE-É");
    expect(await search("case-É")).toEqual(["CASE-É"]);
    expect(await search("case-é")).toEqual([]);
  });

  test("looks in trash only when asked, and never returns Root", async () => {
    const { path } = await folder();
    const file = await api.file(path, "srch-trashed");
    await api.ok("DELETE", `/api/files/${file.id}`);
    expect(await search("srch-trashed")).toEqual([]);
    expect(await search("srch-trashed", "&trash=true")).toEqual(["srch-trashed"]);
    expect((await api.ok("GET", "/api/files/search?q=")).results.map((node: FileNode) => node.path)).not.toContain("/");
  });
});

describe("trash", () => {
  const remove = (node: FileNode, permanent = false) => api.ok("DELETE", `/api/files/${node.id}?permanent=${permanent}`);
  const restore = (node: FileNode) => api.request("POST", `/api/files/restore/${node.id}`);
  const inTrash = async (...nodes: FileNode[]) => {
    const ids = new Set(nodes.map((node) => node.id));
    return (await api.trash()).filter((node) => ids.has(node.id));
  };

  test("keeps a deleted folder together and restores it", async () => {
    const top = await folder();
    const a = await api.mkdir(`${top.path}/a`), file = await api.file(a.path, "f", "kept");
    expect(await remove(a)).toEqual({ status: "success", permanent: false, remote_cleanup: null });
    expect(await api.names(top.path)).toEqual([]);
    expect((await api.fetch(`/api/files/download/${file.id}`)).status).toBe(404);

    const [root, ...others] = await inTrash(a, file);
    expect(others).toEqual([]);
    expect(root).toMatchObject({ id: a.id, name: "a", is_trash: true, original_path: a.path, revision: 1 });
    const inside = await api.ok("GET", `/api/files/trash/${a.id}`);
    expect(inside.current.id).toBe(a.id);
    expect(inside.items.map((node: FileNode) => node.original_path)).toEqual([file.path]);

    expect(await restore(a)).toEqual({ status: 200, body: { status: "success" } });
    expect((await api.ok("GET", `/api/files?path=${a.path}`)).items).toMatchObject([{ id: file.id, path: file.path, revision: 2, original_path: null }]);
    expect(await api.text(file)).toBe("kept");
  });

  test("keeps a separately deleted file out of its folder's restore", async () => {
    const top = await folder();
    const a = await api.mkdir(`${top.path}/a`), first = await api.file(a.path, "first"), second = await api.file(a.path, "second");
    await remove(first);
    await remove(a);
    expect(sortNames(await inTrash(a, first, second))).toEqual(["a", "first"]);
    expect(await restore(first)).toEqual(error(409, "Directory is in trash"));
    await restore(a);
    expect(await api.names(a.path)).toEqual(["second"]);
    await restore(first);
    expect(await api.names(a.path)).toEqual(["first", "second"]);
  });

  test("frees the name, and refuses to restore over its new owner", async () => {
    const { path } = await folder();
    const old = await api.file(path, "f", "old");
    await remove(old);
    const current = await api.file(path, "f", "new");
    expect(current.id).not.toBe(old.id);
    expect(await restore(old)).toEqual(error(409, `Restore destination already exists: ${path}/f`));
    expect(await api.text(current)).toBe("new");
  });

  test("follows its folder when that is renamed", async () => {
    const top = await folder();
    const file = await api.file(top.path, "f");
    await remove(file);
    await api.ok("POST", "/api/files/rename", { node_id: top.id, new_name: `${top.name}-renamed` });
    await restore(file);
    expect(await api.names(`${top.path}-renamed`)).toEqual(["f"]);
  });

  test("sorts folders first, then by character code", async () => {
    const top = await folder();
    const nodes = [await api.file(top.path, "😀"), await api.file(top.path, "～"), await api.file(top.path, "B"), await api.mkdir(`${top.path}/z`)];
    for (const node of nodes) await remove(node);
    expect((await inTrash(...nodes)).map((node) => node.name)).toEqual(["z", "B", "～", "😀"]);
  });

  test("deletes permanently and never reuses an ID", async () => {
    const top = await folder();
    const a = await api.mkdir(`${top.path}/a`), file = await api.file(a.path, "f");
    expect(await remove(a, true)).toEqual({ status: "success", permanent: true, remote_cleanup: "queued" });
    expect(await inTrash(a, file)).toEqual([]);
    expect(await restore(file)).toEqual(error(404, "Item not found"));
    expect((await api.mkdir(`${top.path}/a`)).id).toBeGreaterThan(file.id);
  });

  test("handles repeated, misplaced and impossible requests", async () => {
    const top = await folder();
    const file = await api.file(top.path, "f");
    expect(await restore(file)).toEqual({ status: 200, body: { status: "success" } });
    await remove(file);
    expect((await remove(file)).status).toBe("success");
    expect((await inTrash(file))[0]!.revision).toBe(1);
    expect(await api.request("POST", "/api/files/rename", { node_id: file.id, new_name: "x" })).toEqual(error(403, "Cannot move Root or a trashed item"));
    expect(await api.request("GET", `/api/files/trash/${file.id}`)).toEqual(error(404, "Trashed directory not found"));
    expect(await api.request("GET", `/api/files/trash/${top.id}`)).toEqual(error(404, "Trashed directory not found"));
    expect(await api.request("DELETE", "/api/files/999999")).toEqual(error(404, "Item not found"));
    expect(await api.request("DELETE", "/api/files/1")).toEqual(error(403, "Root cannot be deleted"));
  });
});
