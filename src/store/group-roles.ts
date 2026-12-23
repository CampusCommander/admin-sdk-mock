import type { DatabaseSync } from 'node:sqlite';
import { hasTable, rows } from './sqlite.ts';

export interface GroupRoleRow {
  id: number;
  group_id: string;
  role_id: string;
  empty_first_page: number;
}

/** Every role assignment held directly by one group. */
export function rolesForGroup(
  db: DatabaseSync,
  groupId: string,
): GroupRoleRow[] {
  if (!hasTable(db, 'group_roles')) return [];
  return rows<GroupRoleRow>(
    db
      .prepare(
        'SELECT id, group_id, role_id, empty_first_page FROM group_roles WHERE group_id = ? ORDER BY id',
      )
      .all(groupId),
  );
}

/** The indirect role assignments of a user through the groups it belongs to. */
export function indirectRolesFor(
  db: DatabaseSync,
  userId: string,
): GroupRoleRow[] {
  if (!hasTable(db, 'group_roles')) return [];
  return rows<GroupRoleRow>(
    db
      .prepare(
        `SELECT r.id, r.group_id, r.role_id, r.empty_first_page
         FROM group_roles r
         WHERE EXISTS (
           SELECT 1 FROM group_members m
           WHERE m.group_id = r.group_id AND m.member_id = ? AND m.type = 'USER'
         )
         ORDER BY r.id`,
      )
      .all(userId),
  );
}
