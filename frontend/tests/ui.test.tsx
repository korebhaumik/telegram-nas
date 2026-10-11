import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import FileGrid from "../components/files/FileGrid";
import FileRowList from "../components/files/FileRowList";
import Header from "../components/layout/Header";
import manifest from "../app/manifest";
import { FileNode } from "../lib/types";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const item: FileNode = { id: 1, parent_id: null, name: "A long filename with memories.jpg", path: "/memories.jpg", size: 2048, mime_type: "image/jpeg", is_directory: false, is_trash: false, created_at: "2026-01-01", updated_at: "2026-01-01", revision: 3 };
const noop = () => {};

for (const Component of [FileGrid, FileRowList]) {
  test(`${Component.name} exposes file opening and keeps destructive actions separate`, async () => {
    const open = mock(noop), remove = mock(noop);
    await act(async () => root.render(<Component items={[item]} onItemClick={open} onPreview={noop} onRename={noop} onDelete={remove} />));
    const preview = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview"]')!;
    await act(async () => preview.click());
    expect(open).toHaveBeenCalledWith(item);
    const details = container.querySelector("details")!;
    details.open = true;
    await act(async () => container.querySelector<HTMLButtonElement>(".destructive-action")!.click());
    expect(remove).toHaveBeenCalledWith(item, false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(details.open).toBe(false);
  });
}

test("trash menus offer restore and permanent delete without rename or download", async () => {
  const restore = mock(noop);
  await act(async () => root.render(<FileGrid items={[item]} isTrashView onItemClick={noop} onPreview={noop} onRename={noop} onDelete={noop} onRestore={restore} />));
  expect(container.querySelector(".file-action-menu")!.textContent).toBe("RestoreDelete forever");
  const details = container.querySelector("details")!;
  details.open = true;
  await act(async () => container.querySelector<HTMLButtonElement>(".file-action-menu button")!.click());
  expect(restore).toHaveBeenCalledWith(item);
});

test("header preserves nested trash navigation and exposes view selection", async () => {
  const navigate = mock(noop), changeView = mock(noop);
  await act(async () => root.render(<Header breadcrumbs={[{ id: 2, name: "Old folder", path: "/Old folder" }]} onNavigate={navigate} searchQuery="" onSearchChange={noop} viewMode="grid" onViewModeChange={changeView} onOpenNewFolderModal={noop} onFilesSelected={noop} isTrashView />));
  const crumb = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Old folder")!;
  await act(async () => crumb.click());
  expect(navigate).toHaveBeenCalledWith("/Old folder");
  expect(container.textContent).not.toContain("Upload files");
  expect(container.querySelector('input[type="search"]')?.getAttribute("aria-label")).toBe("Search trash");
  expect(container.querySelector('button[aria-label="Grid view"]')?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="List view"]')!.click());
  expect(changeView).toHaveBeenCalledWith("list");
});

test("PWA manifest supports standalone launch and dedicated maskable icons", () => {
  const config = manifest();
  expect(config.display).toBe("standalone");
  expect(config.start_url).toBe("/");
  expect(config.icons?.some(icon => icon.purpose === "maskable" && icon.sizes === "512x512")).toBe(true);
});
