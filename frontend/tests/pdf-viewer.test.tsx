import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";

const renderPage = mock(() => ({ promise: Promise.resolve(), cancel: mock(() => {}) }));
const getPage = mock(async () => ({
  rotate: 0,
  getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({ width: (rotation % 180 ? 900 : 600) * scale, height: (rotation % 180 ? 600 : 900) * scale }),
  render: renderPage,
}));
const destroy = mock(async () => {});
const getDocument = mock(() => ({ promise: Promise.resolve({ numPages: 4, getPage }), destroy }));
mock.module("pdfjs-dist/legacy/build/pdf.mjs", () => ({ getDocument, GlobalWorkerOptions: { workerSrc: "" } }));
const { default: PdfViewer } = await import("../components/preview/PdfViewer");

class VisibilityObserver {
  static instances: VisibilityObserver[] = [];
  node: Element | null = null;
  disconnected = false;
  constructor(private callback: IntersectionObserverCallback) { VisibilityObserver.instances.push(this); }
  observe(node: Element) { this.node = node; }
  disconnect() { this.disconnected = true; }
  emit(visible: boolean) { this.callback([{ isIntersecting: visible, target: this.node } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
}
class SizeObserver { observe() {} disconnect() {} }

let root: Root;
let container: HTMLDivElement;
const realFetch = globalThis.fetch;
const originalContext = window.HTMLCanvasElement.prototype.getContext;
const globals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  VisibilityObserver.instances = [];
  renderPage.mockClear();
  getPage.mockClear();
  destroy.mockClear();
  getDocument.mockClear();
  globalThis.fetch = mock(async () => new Response(new Uint8Array([1, 2, 3]))) as unknown as typeof fetch;
  const replacements = { IntersectionObserver: VisibilityObserver, ResizeObserver: SizeObserver, requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0), cancelAnimationFrame: clearTimeout };
  for (const [name, value] of Object.entries(replacements)) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  window.HTMLCanvasElement.prototype.getContext = mock(() => ({})) as unknown as typeof originalContext;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
  window.HTMLCanvasElement.prototype.getContext = originalContext;
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
const render = async (src = "/sample.pdf") => { await act(async () => root.render(<PdfViewer src={src} filename="sample.pdf" downloadUrl="/download.pdf" />)); };
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const setInput = async (value: string) => {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Page number"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
};

test("continuous page placeholders fit mobile width and only nearby pages allocate canvases", async () => {
  await render();
  expect(container.querySelectorAll("[data-pdf-page]")).toHaveLength(4);
  expect(container.querySelector(".pdf-scroll-region")?.getAttribute("tabindex")).toBe("0");
  expect(renderPage).not.toHaveBeenCalled();
  await act(async () => VisibilityObserver.instances[0].emit(true));
  expect(renderPage).toHaveBeenCalledTimes(1);
  const canvas = container.querySelector("canvas")!;
  expect(canvas.width).toBe(320); // No desktop minimum scale causing mobile overflow.
  expect(canvas.getAttribute("aria-label")).toBe("sample.pdf, page 1");
  await act(async () => VisibilityObserver.instances[0].emit(false));
  expect(container.querySelector("canvas")).toBeNull();
  expect(canvas.width).toBe(0);
  expect(container.querySelectorAll("[data-pdf-page]")).toHaveLength(4);
});

test("page navigation and page jump clamp to document bounds", async () => {
  await render();
  expect(button("Previous page").disabled).toBe(true);
  await act(async () => button("Next page").click());
  expect(container.textContent).toContain("Page 2 of 4");
  await setInput("999");
  expect(container.textContent).toContain("Page 4 of 4");
  expect(button("Next page").disabled).toBe(true);
  await setInput("0");
  expect(container.querySelector<HTMLInputElement>("input")!.value).toBe("4");
});

test("zoom, rotation, fit width and source changes update page geometry safely", async () => {
  await render();
  await act(async () => VisibilityObserver.instances[0].emit(true));
  const shell = container.querySelector<HTMLElement>("[data-pdf-page]")!;
  await act(async () => button("Zoom in").click());
  expect(shell.style.width).toBe("400px");
  await act(async () => button("Fit to width").click());
  expect(shell.style.width).toBe("320px");
  await act(async () => button("Rotate clockwise").click());
  expect(Number.parseFloat(shell.style.height)).toBeCloseTo(320 * 600 / 900);
  await render("/another.pdf");
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(container.querySelector<HTMLElement>("[data-pdf-page]")!.style.height).toBe("480px");
  expect(container.textContent).toContain("Page 1 of 4");
});

test("scrolling updates the reading page and keyboard navigation stays in the scroll region", async () => {
  await render();
  const scroller = container.querySelector<HTMLDivElement>(".pdf-scroll-region")!;
  scroller.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
  const shells = Array.from(container.querySelectorAll<HTMLElement>("[data-pdf-page]"));
  shells.forEach((shell, index) => { shell.getBoundingClientRect = () => ({ top: 12 + index * 496 - scroller.scrollTop, height: 480 } as DOMRect); });
  await act(async () => {
    scroller.scrollTop = 496;
    scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  expect(container.textContent).toContain("Page 2 of 4");
  await act(async () => scroller.dispatchEvent(new window.KeyboardEvent("keydown", { key: "End", bubbles: true })));
  expect(container.textContent).toContain("Page 4 of 4");
  expect(scroller.scrollTop).toBe(1488);
});

test("zoom keeps the same page and relative reading position", async () => {
  await render();
  const scroller = container.querySelector<HTMLDivElement>(".pdf-scroll-region")!;
  scroller.getBoundingClientRect = () => ({ top: 0 } as DOMRect);
  const shells = Array.from(container.querySelectorAll<HTMLElement>("[data-pdf-page]"));
  shells.forEach((shell, index) => { shell.getBoundingClientRect = () => ({ top: 12 + index * (Number.parseFloat(shell.style.height) + 16) - scroller.scrollTop, height: Number.parseFloat(shell.style.height) } as DOMRect); });
  await act(async () => {
    scroller.scrollTop = 496 + 240;
    scroller.dispatchEvent(new window.Event("scroll", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  await act(async () => button("Zoom in").click());
  expect(scroller.scrollTop).toBe(616 + 300);
  expect(container.textContent).toContain("Page 2 of 4");
});

test("leaving a page cancels rendering and late completion cannot publish a canvas", async () => {
  let finish!: () => void;
  const cancel = mock(() => {});
  renderPage.mockImplementationOnce(() => ({ promise: new Promise<void>(resolve => { finish = resolve; }), cancel }));
  await render();
  await act(async () => VisibilityObserver.instances[0].emit(true));
  expect(container.querySelector("canvas")).toBeNull();
  await act(async () => VisibilityObserver.instances[0].emit(false));
  expect(cancel).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(container.querySelector("canvas")).toBeNull();
});

test("a failed page can retry without hiding the rest of the document", async () => {
  renderPage.mockImplementationOnce(() => ({ promise: Promise.reject(new Error("Damaged page")), cancel: mock(() => {}) }));
  await render();
  await act(async () => VisibilityObserver.instances[0].emit(true));
  expect(container.textContent).toContain("Damaged page");
  expect(container.querySelectorAll("[data-pdf-page]")).toHaveLength(4);
  await act(async () => Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Retry page")!.click());
  expect(container.querySelector("canvas")).not.toBeNull();
  expect(container.textContent).not.toContain("Damaged page");
});

test("load failure offers retry and native/download fallbacks", async () => {
  globalThis.fetch = mock(async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await render();
  expect(container.textContent).toContain("HTTP 503");
  expect(container.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe("/sample.pdf");
  expect(container.querySelector("a[download]")?.getAttribute("href")).toBe("/download.pdf");
  globalThis.fetch = mock(async () => new Response(new Uint8Array([1]))) as unknown as typeof fetch;
  await act(async () => Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Retry")!.click());
  expect(container.querySelectorAll("[data-pdf-page]")).toHaveLength(4);
});

test("vendored PDF.js assets match the installed package", async () => {
  const assets = { "pdf.worker.min.mjs": "legacy/build", "jbig2.wasm": "wasm", "openjpeg.wasm": "wasm", "qcms_bg.wasm": "wasm" };
  for (const [name, folder] of Object.entries(assets)) {
    const digest = async (path: string) => Bun.hash(await Bun.file(`${import.meta.dir}/../${path}/${name}`).arrayBuffer());
    expect(await digest("public/pdfjs")).toBe(await digest(`node_modules/pdfjs-dist/${folder}`));
  }
});
