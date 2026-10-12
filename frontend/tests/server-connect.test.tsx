import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import ServerConnectModal from "../components/modals/ServerConnectModal";
import { getCustomServerUrl, setCustomServerUrl } from "../lib/api";

let root: Root;
let container: HTMLDivElement;
const realFetch = globalThis.fetch;
const stats = { status: "online", storage: { total_bytes: 1024, total_files: 2 }, config: {} };
const close = mock(() => {});
const connected = mock(() => {});
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(node => node.textContent === label)!;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  close.mockClear();
  connected.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  globalThis.fetch = mock(async () => Response.json(stats)) as unknown as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});
const render = async () => { await act(async () => root.render(<ServerConnectModal isOpen onClose={close} onConnected={connected} />)); };
const change = async (selector: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};

test("default connection needs no credentials and testing does not save or close", async () => {
  await render();
  expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby")).toBe("server-connect-title");
  expect(document.querySelector("#server-password")).toBeNull();
  await act(async () => button("Test connection").click());
  expect(globalThis.fetch).toHaveBeenCalledWith("/api/system/stats", expect.anything());
  expect(document.body.textContent).toContain("Ready to connect");
  expect(close).not.toHaveBeenCalled();
  await act(async () => button("Connect").click());
  expect(connected).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test("custom URL validation blocks invalid addresses and clears stale results", async () => {
  await render();
  await act(async () => button("Custom server").click());
  expect(button("Connect").disabled).toBe(true);
  await change("#server-endpoint", "javascript:alert(1)");
  expect(document.querySelector("#server-endpoint")?.getAttribute("aria-invalid")).toBe("true");
  expect(button("Test connection").disabled).toBe(true);
  await change("#server-endpoint", "https://nas.example.com");
  await act(async () => button("Test connection").click());
  expect(document.body.textContent).toContain("Ready to connect");
  await change("#server-endpoint", "https://other.example.com");
  expect(document.body.textContent).not.toContain("Ready to connect");
});

test("login-required feedback reveals optional credentials and supports password visibility", async () => {
  globalThis.fetch = mock(async () => new Response("", { status: 401 })) as unknown as typeof fetch;
  await render();
  await act(async () => button("Test connection").click());
  expect(document.body.textContent).toContain("This engine requires a login");
  expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
  expect(button("Connect").disabled).toBe(true);
  await change("#server-password", "a-strong-password");
  expect(document.body.textContent).not.toContain("This engine requires a login");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Show password"]')!.click());
  expect(document.querySelector<HTMLInputElement>("#server-password")!.type).toBe("text");
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(document.querySelector("#server-password")).toBeNull();
  expect(button("Connect").disabled).toBe(false);
});

test("failed default connection preserves the active custom server", async () => {
  setCustomServerUrl("https://old.example.com");
  globalThis.fetch = mock(async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await render();
  await act(async () => button("Default engine").click());
  await act(async () => button("Connect").click());
  expect(getCustomServerUrl()).toBe("https://old.example.com");
  expect(document.body.textContent).toContain("HTTP 503");
  expect(close).not.toHaveBeenCalled();
});

test("closing during verification prevents a late response from switching servers", async () => {
  setCustomServerUrl("https://old.example.com");
  let finish!: (response: Response) => void;
  globalThis.fetch = mock(() => new Promise<Response>(resolve => { finish = resolve; })) as unknown as typeof fetch;
  await render();
  await act(async () => button("Default engine").click());
  await act(async () => button("Connect").click());
  expect(button("Connecting…").disabled).toBe(true);
  await act(async () => root.render(<ServerConnectModal isOpen={false} onClose={close} onConnected={connected} />));
  await act(async () => finish(Response.json(stats)));
  expect(getCustomServerUrl()).toBe("https://old.example.com");
  expect(connected).not.toHaveBeenCalled();
});
