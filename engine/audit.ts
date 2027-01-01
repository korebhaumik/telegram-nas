/** Offline checks and repairs, for the command line. */
import type { Services } from "./app";
import { messageOf, VaultError } from "./errors";
import { Spool } from "./spool";
import { type Node, splitPath } from "./tree";

export interface Finding {
  id: number;
  path: string;
  issue: string;
}

/** Checks every file's records; with `remote`, also downloads and verifies every chunk, past the cache. */
export async function auditVault({ tree, reader }: Services, remote: boolean): Promise<Finding[]> {
  const nodes = tree.everything(), byId = new Map(nodes.map((node) => [node.id, node])), findings: Finding[] = [];
  for (const node of nodes) {
    const report = (issue: string) => findings.push({ id: node.id, path: node.path, issue });
    if (node.path === "/" && (node.is_trash || !node.is_directory || node.parent_id !== null)) report("invalid Root");
    if (node.path !== "/" && !byId.get(node.parent_id ?? 0)?.is_directory) report("missing/non-directory parent");
    const seen = new Set<number>();
    for (let current: Node | undefined = node; current; current = byId.get(current.parent_id ?? 0)) {
      if (seen.has(current.id)) {
        report("parent cycle");
        break;
      }
      seen.add(current.id);
    }
    if (node.is_directory) continue;
    try {
      if (reader.contents(node).chunks.some((chunk) => chunk.encrypted_size > 20_000_000)) report("legacy oversized chunks: preserve cache and rechunk");
      if (remote) await reader.verifyRemote(node);
    } catch (error) {
      report(messageOf(error));
    }
  }
  return findings;
}

/** Stores a file again in today's format. The old version stays until the new one is complete. */
export async function rechunk({ tree, reader, uploads }: Services, id: number): Promise<Node> {
  const node = tree.byId(id);
  if (!node || node.is_directory || node.is_trash) throw new VaultError("Select an active regular file");
  using file = reader.open(id, node.revision);
  await using spool = await Spool.from(node.size ? reader.range(file, 0, node.size - 1) : (async function* () {})());
  const { parent, name } = splitPath(node.path);
  return await uploads.upload(spool, parent, name, node.mime_type, { expected: { id, revision: node.revision } });
}
