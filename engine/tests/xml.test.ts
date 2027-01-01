import { expect, test } from "bun:test";
import { child, elements, parseXml, renderXml, textOf } from "../xml";

test("XML with namespaces, entities and CDATA", () => {
  const root = parseXml('<?xml version="1.0"?><!-- note --><a:prop xmlns:a="DAV:" xmlns="urn:x"><one b="2"/><a:two>x &amp; &#233;<![CDATA[<y>]]></a:two></a:prop>\n');
  expect(elements(root).map(({ ns, name }) => [ns, name])).toEqual([["urn:x", "one"], ["DAV:", "two"]]);
  expect(textOf(child(root, "two")!)).toBe("x & é<y>");
  expect(renderXml(root)).toBe('<D:prop><one xmlns="urn:x"/><D:two>x &amp; é&lt;y&gt;</D:two></D:prop>');
});

test.each([
  "", "text", "<a>", "<a></b>", "<a/><b/>", "<a>&nope;</a>", "<a>& b</a>", "<x:a/>", '<a b="<"/>', "<a b=1/>", '<!DOCTYPE a><a/>', `${"<a>".repeat(100)}${"</a>".repeat(100)}`,
])("refuses %p", (text) => expect(() => parseXml(text)).toThrow("Malformed XML"));

test("a long malformed document is refused quickly", () => {
  const started = performance.now();
  for (const text of [`<a${" b".repeat(100_000)}`, `<a ${'b="c" '.repeat(50_000)}`, "<".repeat(200_000), "<!--".repeat(50_000)]) expect(() => parseXml(text)).toThrow();
  expect(performance.now() - started).toBeLessThan(2000);
});
