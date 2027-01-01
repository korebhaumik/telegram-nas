import { test } from "bun:test";
import { engineCommand } from "./harness";

/**
 * For known bugs of the Python engine: use this in place of `test`. They are a todo for Python, but its
 * replacement must not have them, so there the test has to pass.
 */
export const fixedInPort = engineCommand().some((part) => part.endsWith("main.py")) ? test.todo : test;
