// Builds an in-memory database with AmberOne's calendar-related schema from the vendored fixture (amberone-schema.sql).
import { readFileSync } from "node:fs";
import { TestD1 } from "../helpers.mjs";

export const AMBERONE_SCHEMA_SQL = readFileSync(new URL("./amberone-schema.sql", import.meta.url), "utf8");

export function amberOneSchemaDb() {
  const db = new TestD1();
  db.exec(AMBERONE_SCHEMA_SQL);
  return db;
}
