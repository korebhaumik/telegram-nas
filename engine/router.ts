/** Matches API requests to their handlers, and reads their parameters as strictly as FastAPI did. */
import { VaultError } from "./errors";
import { type Exchange, InvalidRequest } from "./http";

type Handler = (exchange: Exchange, params: Record<string, string>) => void | Promise<void>;
const BODY_LIMIT = 1024 * 1024;

export class Router {
  private readonly routes: { method: string; pattern: RegExp; handler: Handler }[] = [];

  /** `{name}` in a path matches one segment. */
  on(methods: string, path: string, handler: Handler): this {
    const pattern = new RegExp(`^${path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)")}$`);
    for (const method of methods.split("|")) this.routes.push({ method, pattern, handler });
    return this;
  }

  async handle(exchange: Exchange): Promise<void> {
    const allowed: string[] = [];
    for (const { method, pattern, handler } of this.routes) {
      const match = pattern.exec(exchange.path);
      if (match && method === exchange.method) return void (await handler(exchange, { ...match.groups }));
      if (match) allowed.push(method);
    }
    throw allowed.length ? new VaultError("Method Not Allowed", 405, { Allow: allowed.join(", ") }) : new VaultError("Not Found", 404);
  }
}

const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** A whole number from a path or query. */
export function integerParam(where: string, name: string, value: string | null | undefined, { minimum = -Infinity }: { minimum?: number } = {}): number {
  const number = value != null && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < minimum) throw new InvalidRequest([where, name], value == null ? "Field required" : "Input should be a valid integer");
  return number;
}

export function flagParam(query: URLSearchParams, name: string): boolean {
  const value = query.get(name)?.toLowerCase();
  if (value === undefined || ["0", "false", "f", "no", "n", "off"].includes(value)) return false;
  if (["1", "true", "t", "yes", "y", "on"].includes(value)) return true;
  throw new InvalidRequest(["query", name], "Input should be a valid boolean");
}

/** The fields of a JSON body. Unknown ones are ignored. */
export class JsonBody {
  private constructor(private readonly fields: Record<string, unknown>) {}

  static async read(exchange: Exchange): Promise<JsonBody> {
    const type = exchange.header("content-type");
    const text = await exchange.text(BODY_LIMIT);
    let value: unknown;
    try {
      value = type === undefined || /^application\/([\w.-]+\+)?json\s*(;|$)/i.test(type) ? JSON.parse(text) : undefined;
    } catch {
      value = undefined;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InvalidRequest(["body"], "Input should be a valid JSON object");
    return new JsonBody(value as Record<string, unknown>);
  }

  text(name: string, fallback?: string): string {
    const value = this.fields[name] === undefined ? fallback : this.fields[name];
    if (typeof value !== "string") throw new InvalidRequest(["body", name], value === undefined ? "Field required" : "Input should be a valid string");
    return value;
  }

  integer(name: string): number {
    const value = this.fields[name], number = typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : value;
    if (!isInteger(number)) throw new InvalidRequest(["body", name], value === undefined ? "Field required" : "Input should be a valid integer");
    return number;
  }
}
