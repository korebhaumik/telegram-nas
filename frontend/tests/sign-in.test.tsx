import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { AuthRequiredError, EngineUnreachableError, fetchDirectory, getAuthHeaders, getRememberedUsername, loginServer } from "../lib/api";
import SignInPanel from "../components/auth/SignInPanel";

const ENGINE = "https://engine.example.com";
const realFetch = globalThis.fetch;
const originalApiUrl = process.env.NEXT_PUBLIC_API_URL;
let root: Root | null = null;
let container: HTMLDivElement;
const fetchMock = () => globalThis.fetch as unknown as ReturnType<typeof mock>;

beforeEach(() => {
  process.env.NEXT_PUBLIC_API_URL = ENGINE;
  localStorage.clear();
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
  globalThis.fetch = realFetch;
  if (originalApiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = originalApiUrl;
});

test("a 401 is reported as a sign-in, and the rejected token is dropped", async () => {
  localStorage.setItem(`nas_session:${ENGINE}`, "expired-token");
  globalThis.fetch = mock(async () => Response.json({ detail: "Not authenticated" }, { status: 401 })) as unknown as typeof fetch;
  await expect(fetchDirectory("/")).rejects.toBeInstanceOf(AuthRequiredError);
  expect(getAuthHeaders(ENGINE)).toEqual({});
});

test("a network failure is reported as unreachable, not as a sign-in", async () => {
  globalThis.fetch = mock(async () => { throw new TypeError("Load failed"); }) as unknown as typeof fetch;
  await expect(fetchDirectory("/")).rejects.toBeInstanceOf(EngineUnreachableError);
});

test("staying signed in keeps the session across app restarts; otherwise it stays in the tab", async () => {
  globalThis.fetch = mock(async () => Response.json({ access_token: "write", media_token: "media" })) as unknown as typeof fetch;
  await loginServer(ENGINE, "kore", "pw", true);
  expect(localStorage.getItem(`nas_session:${ENGINE}`)).toBe("write");
  expect(sessionStorage.getItem(`nas_session:${ENGINE}`)).toBeNull();
  expect(getRememberedUsername()).toBe("kore");

  await loginServer(ENGINE, "kore", "pw", false);
  expect(sessionStorage.getItem(`nas_session:${ENGINE}`)).toBe("write");
  expect(localStorage.getItem(`nas_session:${ENGINE}`)).toBeNull();
  expect(getAuthHeaders(ENGINE)).toEqual({ Authorization: "Bearer write" });
});

test("the sign-in panel logs in to the current engine and tells every view to reload", async () => {
  localStorage.setItem("nas_web_username", "kore");
  globalThis.fetch = mock(async () => Response.json({ access_token: "write", media_token: "media" })) as unknown as typeof fetch;
  const reloaded = mock(() => {});
  window.addEventListener("nas_server_url_changed", reloaded);
  root = createRoot(container);
  await act(async () => root!.render(<SignInPanel onChangeServer={() => {}} />));

  const username = container.querySelector<HTMLInputElement>("#sign-in-username")!;
  expect(username.value).toBe("kore");
  expect(container.textContent).toContain("engine.example.com");
  const password = container.querySelector<HTMLInputElement>("#sign-in-password")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(password, "secret");
    password.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));

  const [url, init] = fetchMock().mock.calls[0];
  expect(url).toBe(`${ENGINE}/api/auth/session`);
  expect((init as RequestInit).method).toBe("POST");
  expect(localStorage.getItem(`nas_session:${ENGINE}`)).toBe("write");
  expect(reloaded).toHaveBeenCalledTimes(1);
  window.removeEventListener("nas_server_url_changed", reloaded);
});
