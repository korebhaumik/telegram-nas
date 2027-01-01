import type { Bytes } from "../crypto";
import type { Source } from "../spool";

export const source = (content: Bytes): Source => ({ size: content.length, read: async (start, into) => (into.set(content.subarray(start, start + into.length)), into) });
