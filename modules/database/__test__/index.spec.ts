import { beforeEach, expect, test } from "vitest";

import { Database } from "../index";

let db: Database;

beforeEach(() => {
  // An in-memory database gives each test a clean schema without touching the
  // filesystem (and therefore without Windows file-lock cleanup problems).
  db = new Database(":memory:");
});

test("executes named statements and returns rows", async () => {
  const create = await db.execNamed("CREATE TABLE track (id INTEGER PRIMARY KEY, name TEXT)", {});
  expect(create).toEqual([0, []]);

  const insert = await db.execNamed("INSERT INTO track (name) VALUES (:name)", { name: "song" });
  expect(insert).toEqual([1, []]);

  const [changes, rows] = await db.execNamed("SELECT id, name FROM track WHERE name = :name", {
    name: "song",
  });
  expect(changes).toBe(0);
  expect(rows).toEqual([{ id: 1, name: "song" }]);
});

test("executes positional statements and converts null and boolean parameters", async () => {
  await db.exec("CREATE TABLE value (id INTEGER PRIMARY KEY, data)", []);
  expect(await db.exec("INSERT INTO value (data) VALUES (?)", [null])).toEqual([1, []]);
  expect(await db.exec("INSERT INTO value (data) VALUES (?)", [true])).toEqual([1, []]);
  expect(await db.exec("INSERT INTO value (data) VALUES (?)", [1.5])).toEqual([1, []]);

  const [, rows] = await db.exec("SELECT id, data FROM value ORDER BY id", []);
  expect(rows).toEqual([
    { id: 1, data: null },
    { id: 2, data: 1 },
    { id: 3, data: 1.5 },
  ]);
});

test("rejects statements that fail", async () => {
  await expect(db.execNamed("SELECT * FROM missing_table", {})).rejects.toThrow(
    /no such table: missing_table/
  );
  await expect(db.exec("INVALID SQL", [])).rejects.toThrow(/syntax error/);
});

test("executeSql returns string rows and performance data", async () => {
  const [status, rows, performance] = await db.executeSql(
    "CREATE TABLE batch (id INTEGER, name TEXT); INSERT INTO batch VALUES (1, 'a'); SELECT id, name FROM batch;"
  );
  expect(status).toBe(0);
  expect(rows).toEqual([{ id: "1", name: "a" }]);
  expect(performance).toHaveLength(3);
  expect(performance[2]).toBe(1);

  const [emptyStatus, emptyRows] = await db.executeSql("CREATE TABLE empty (id INTEGER)");
  expect(emptyStatus).toBe(0);
  expect(emptyRows).toBeUndefined();
});

test("executeTransaction commits every statement or rolls the whole batch back", async () => {
  await db.execNamed("CREATE TABLE tx (id INTEGER PRIMARY KEY, name TEXT)", {});

  const [, rows] = await db.executeTransaction(
    "INSERT INTO tx (name) VALUES ('a'); INSERT INTO tx (name) VALUES ('b'); SELECT name FROM tx ORDER BY id;"
  );
  expect(rows).toEqual([{ name: "a" }, { name: "b" }]);

  await expect(
    db.executeTransaction("INSERT INTO tx (name) VALUES ('rolled back'); INVALID SQL")
  ).rejects.toThrow(/syntax error/);

  const [, count] = await db.exec("SELECT count(*) AS count FROM tx", []);
  expect(count).toEqual([{ count: 2 }]);
});

test("executeSqls returns the last statement's rows as strings", async () => {
  await db.execNamed("CREATE TABLE multi (id INTEGER PRIMARY KEY, name TEXT)", {});
  await db.execNamed("INSERT INTO multi (name) VALUES ('a'), ('b')", {});

  const result = await db.executeSqls([
    "SELECT name FROM multi WHERE id = 1",
    "SELECT name FROM multi ORDER BY id",
  ]);
  expect(result).toEqual({ value: [["a"], ["b"]] });
});

test("reports the database path", () => {
  expect(db.filePath).toBe("");
});
