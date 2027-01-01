/** Loaded by bunfig.toml before the tests, so this hook runs once every test has finished. */
import { afterAll } from "bun:test";
import { disposeAll } from "./harness";

afterAll(disposeAll, 20_000);
