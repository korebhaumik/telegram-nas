/** A thin HTTP client for contract tests: it reports what the engine answered and decides nothing. */
import type { Engine } from "./harness";

export interface FileNode {
  id: number;
  parent_id: number | null;
  name: string;
  path: string;
  is_directory: boolean;
  size: number;
  mime_type: string;
  sha256_hash: string | null;
  is_trash: boolean;
  revision: number;
  original_path: string | null;
  created_at: string;
  updated_at: string;
  chunks_count: number;
}

export interface Answer {
  status: number;
  // Bodies differ per route; each test checks the shape it relies on.
  body: any;
}

export class Client {
  constructor(private readonly engine: Engine) {}

  fetch(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${this.engine.url}${path}`, init);
  }

  async request(method: string, path: string, body?: unknown): Promise<Answer> {
    const response = await this.fetch(path, {
      method,
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text };
    }
  }

  upload(parent: string, name: string, content: string | Uint8Array<ArrayBuffer>, extra: Record<string, string> = {}): Promise<Answer> {
    const form = new FormData();
    form.set("file", new File([content], name));
    form.set("parent_path", parent);
    for (const [key, value] of Object.entries(extra)) form.set(key, value);
    return this.fetch("/api/files/upload", { method: "POST", body: form })
      .then(async (response) => ({ status: response.status, body: await response.json() }));
  }

  /** Publishes through a resumable session, which takes names and types exactly as given. */
  async publish(parent: string, filename: string, content: string, mime_type?: string): Promise<FileNode> {
    const id = crypto.randomUUID();
    await this.ok("POST", "/api/files/uploads", { upload_id: id, filename, size: Buffer.byteLength(content), parent_path: parent, mime_type });
    if (content) await this.ok("PUT", `/api/files/uploads/${id}?offset=0`, content);
    await this.ok("POST", `/api/files/uploads/${id}/complete`);
    return (await this.finished(id)).node;
  }

  async finished(id: string): Promise<any> {
    for (let tries = 0; tries < 200; tries++) {
      const session = await this.ok("GET", `/api/files/uploads/${id}`);
      if (session.state === "complete") return session;
      if (session.state === "failed") throw new Error(`Upload failed: ${session.error}`);
      await Bun.sleep(25);
    }
    throw new Error("The upload did not finish");
  }

  /** The body of a request that must succeed. */
  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const answer = await this.request(method, path, body);
    if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  }

  async mkdir(path: string): Promise<FileNode> {
    return (await this.ok("POST", "/api/files/mkdir", { path })).node;
  }

  async file(parent: string, name: string, content = name): Promise<FileNode> {
    const { status, body } = await this.upload(parent, name, content);
    if (status !== 200) throw new Error(`upload ${name}: ${status} ${JSON.stringify(body)}`);
    return body.node;
  }

  async names(path: string, query = ""): Promise<string[]> {
    const { items } = await this.ok("GET", `/api/files?path=${encodeURIComponent(path)}${query}`);
    return (items as FileNode[]).map((item) => item.name);
  }

  async trash(): Promise<FileNode[]> {
    return (await this.ok("GET", "/api/files?trash=true")).items;
  }

  text(node: { id: number }): Promise<string> {
    return this.fetch(`/api/files/download/${node.id}`).then((response) => response.text());
  }
}
