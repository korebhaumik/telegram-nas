import { expect, test } from "bun:test";
import { Locks, lockSeconds } from "../locks";

test("locks reach into folders, and never sideways", () => {
  const locks = new Locks(), none = new Set<string>();
  const { token } = locks.create("/a", { shared: false, deep: true, owner: "" }, 60);
  for (const path of ["/a", "/a/b/c"]) expect(() => locks.guard(path, none)).toThrow("Locked");
  for (const path of ["/ab", "/", "/b"]) expect(() => locks.guard(path, none)).not.toThrow();
  expect(() => locks.guard("/", none, { contents: true })).toThrow("Locked");
  expect(() => locks.guard("/a/b", new Set([token]))).not.toThrow();
  locks.forget("/a");
  expect(() => locks.guard("/a", none)).not.toThrow();
});

test("lock times", () => expect(["Second-60", "Infinite, Second-4100000000", undefined, "Second-0"].map(lockSeconds)).toEqual([60, 604_800, 604_800, 1]));
