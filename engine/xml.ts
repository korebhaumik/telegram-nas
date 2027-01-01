/** The little XML that WebDAV needs. Refuses document types, and with them entity tricks. */
import { VaultError } from "./errors";

export interface Element {
  ns: string;
  name: string;
  children: (Element | string)[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const malformed = () => new VaultError("Malformed XML body", 400);

export const escapeXml = (text: string): string => text.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);

function unescape(text: string): string {
  return text.replace(/&([^;\s]*;?)/g, (_, entity: string) => {
    const name = entity.slice(0, -1), code = /^#x[0-9a-f]+$/i.test(name) ? parseInt(name.slice(2), 16) : /^#\d+$/.test(name) ? Number(name.slice(1)) : null;
    if (!entity.endsWith(";") || (code === null ? !ENTITIES[name] : !code || code > 0x10ffff)) throw malformed();
    return code === null ? ENTITIES[name]! : String.fromCodePoint(code);
  });
}

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s<>/]+)\s*>|<([^\s<>/!?]+)((?:\s+[^\s=<>/]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/y;
const MAX_DEPTH = 64;

export function parseXml(text: string): Element {
  const top: Element = { ns: "", name: "", children: [] };
  const open: { element: Element; tag: string; spaces: Record<string, string> }[] = [{ element: top, tag: "", spaces: { "": "", xml: "http://www.w3.org/XML/1998/namespace" } }];
  TOKEN.lastIndex = text.startsWith("\ufeff") ? 1 : 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (!match) throw malformed();
    const [, cdata, closing, opening, attributes = "", empty, content] = match, current = open.at(-1)!;
    if (cdata !== undefined || content !== undefined) {
      const value = cdata ?? unescape(content!);
      if (open.length > 1) current.element.children.push(value);
      else if (cdata !== undefined || value.trim()) throw malformed();
    } else if (closing !== undefined) {
      if (open.length === 1 || closing !== current.tag) throw malformed();
      open.pop();
    } else if (opening !== undefined) {
      if (open.length > MAX_DEPTH) throw malformed();
      const spaces = { ...current.spaces };
      for (const [, name, value] of attributes.matchAll(/([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
        if (name === "xmlns") spaces[""] = unescape(value!.slice(1, -1));
        else if (name!.startsWith("xmlns:")) spaces[name!.slice(6)] = unescape(value!.slice(1, -1));
      }
      const colon = opening.indexOf(":"), ns = spaces[opening.slice(0, Math.max(0, colon))];
      if (ns === undefined) throw malformed();
      const element: Element = { ns, name: opening.slice(colon + 1), children: [] };
      current.element.children.push(element);
      if (!empty) open.push({ element, tag: opening, spaces });
    }
  }
  const roots = elements(top);
  if (open.length !== 1 || roots.length !== 1) throw malformed();
  return roots[0]!;
}

export const elements = (element: Element): Element[] => element.children.filter((child) => typeof child !== "string");
export const textOf = (element: Element): string => element.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
/** A child in the DAV: namespace. */
export const child = (element: Element | undefined, name: string): Element | undefined => element && elements(element).find((item) => item.ns === "DAV:" && item.name === name);

/** Writes an element where `D:` stands for DAV:. Attributes are not kept. */
export function renderXml({ ns, name, children }: Element, inner = children.map((item) => (typeof item === "string" ? escapeXml(item) : renderXml(item))).join("")): string {
  const tag = ns === "DAV:" ? `D:${name}` : name, space = ns === "DAV:" ? "" : ` xmlns="${escapeXml(ns)}"`;
  return inner ? `<${tag}${space}>${inner}</${tag}>` : `<${tag}${space}/>`;
}
