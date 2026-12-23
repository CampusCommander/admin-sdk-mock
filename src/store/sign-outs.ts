import type { DatabaseSync } from 'node:sqlite';
import { hasTable, rows } from './sqlite.ts';

export interface SignOutSummary {
  id: string;
  primaryEmail: string;
  signOutCount: number;
  lastSignOutTime: string | null;
}

interface SignOutRow {
  user_id: string;
  count: number;
  last_at: number;
}

/** Add one sign-out of a user at `at`. The table appears on first use. */
export function recordSignOut(
  db: DatabaseSync,
  userId: string,
  at: number,
): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS user_sign_outs (user_id TEXT PRIMARY KEY, count INTEGER NOT NULL, last_at INTEGER NOT NULL)',
  );
  db.prepare(
    'INSERT INTO user_sign_outs (user_id, count, last_at) VALUES (?, 1, ?) ON CONFLICT (user_id) DO UPDATE SET count = count + 1, last_at = excluded.last_at',
  ).run(userId, at);
}

/** One sign-out summary for every live user, in seed order. */
export function signOutReport(db: DatabaseSync): SignOutSummary[] {
  const users = rows<{ id: string; primary_email: string }>(
    db.prepare('SELECT id, primary_email FROM users ORDER BY ord').all(),
  );
  if (!hasTable(db, 'user_sign_outs'))
    return users.map((user) => ({
      id: user.id,
      primaryEmail: user.primary_email,
      signOutCount: 0,
      lastSignOutTime: null,
    }));
  const records = new Map(
    rows<SignOutRow>(
      db.prepare('SELECT user_id, count, last_at FROM user_sign_outs').all(),
    ).map((entry) => [entry.user_id, entry]),
  );
  return users.map((user) => {
    const record = records.get(user.id);
    return {
      id: user.id,
      primaryEmail: user.primary_email,
      signOutCount: record?.count ?? 0,
      lastSignOutTime: record ? new Date(record.last_at).toISOString() : null,
    };
  });
}
