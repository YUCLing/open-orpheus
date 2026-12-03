import os from "node:os";
import { resolve } from "node:path";

import { expect, test } from "vitest";

import { Database } from "../index";

const dbFile = resolve(os.tmpdir(), "open-orpheus-tmp-db.db");

test("can create database", () => {
  expect(() => new Database(dbFile)).not.toThrow();
});
