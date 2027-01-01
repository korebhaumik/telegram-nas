import { expect, test } from "bun:test";
import { guessType, servedType } from "../types";

test("file types", () => {
  expect(["a.PDF", "a.tar.gz", "a.tgz", "a", ".png", "a.zzz"].map(guessType)).toEqual(["application/pdf", "application/x-tar", "application/x-tar", null, null, null]);
  expect([servedType("application/octet-stream", "a.png"), servedType("text/x\r\nEvil: 1", "a")]).toEqual(["image/png", "application/octet-stream"]);
});
