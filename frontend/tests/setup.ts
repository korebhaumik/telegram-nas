import { JSDOM } from "jsdom";

const browser = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost:3000" }).window;
for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Node", "MutationObserver", "CustomEvent"] as const) {
  const value = name === "window" ? browser : browser[name];
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true });
