import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { rows } from '../store/sqlite.ts';

/** What a projected hash leaves out. */
export interface HashOptions {
  /** Column names to leave out of every row that holds them. */
  skipColumns?: readonly string[];
  /** Values of the `meta` key column to leave out. */
  skipMetaKeys?: readonly string[];
}

/** Hash every row of every table in insertion order. */
export function hashDatabase(
  db: DatabaseSync,
  options: HashOptions = {},
): string {
  const hash = createHash('sha256');
  const skip = new Set(options.skipColumns ?? []);
  const skipMeta = new Set(options.skipMetaKeys ?? []);
  const tables = rows<{ name: string }>(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all(),
  );
  for (const { name } of tables) {
    hash.update(name);
    for (const value of db
      .prepare(`SELECT * FROM "${name}" ORDER BY rowid`)
      .iterate()) {
      const entry = value as Record<string, unknown>;
      if (name === 'meta' && skipMeta.has(String(entry.key))) continue;
      const projected =
        skip.size === 0
          ? entry
          : Object.fromEntries(
              Object.entries(entry).filter(([key]) => !skip.has(key)),
            );
      hash.update(JSON.stringify(projected));
    }
  }
  return hash.digest('hex');
}
