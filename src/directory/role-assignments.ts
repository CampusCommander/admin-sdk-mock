import type { ApiResponse, Call } from '../http/types.ts';
import {
  indirectRolesFor,
  rolesForGroup,
  type GroupRoleRow,
} from '../store/group-roles.ts';
import { findGroup, type GroupRow } from '../store/group-lookup.ts';
import {
  decodePageToken,
  encodePageToken,
  fingerprint,
} from '../store/page-token.ts';
import { rows } from '../store/sqlite.ts';
import { findUser, type UserRow } from '../store/user-lookup.ts';
import {
  boolParam,
  domainOf,
  intParam,
  invalidArgument,
  resolveCustomer,
  withEtag,
} from './common.ts';

/** Ruling: a super administrator holds the predefined role with ID 1001. */
export const SUPER_ADMIN_ROLE_ID = '1001';
/** Ruling: a delegated administrator holds the predefined role with ID 1002. */
export const DELEGATED_ADMIN_ROLE_ID = '1002';

const KIND = 'admin#directory#roleAssignment';
const LIST_KIND = 'admin#directory#roleAssignments';

interface Assignment {
  roleAssignmentId: string;
  roleId: string;
  assignedTo: string;
  assigneeType: 'user' | 'group';
  scopeType: string;
}

function directAssignments(user: UserRow): Assignment[] {
  const ord = String(user.ord).padStart(10, '0');
  const items: Assignment[] = [];
  if (user.is_admin === 1)
    items.push({
      roleAssignmentId: `2${ord}1`,
      roleId: SUPER_ADMIN_ROLE_ID,
      assignedTo: user.id,
      assigneeType: 'user',
      scopeType: 'CUSTOMER',
    });
  if (user.is_delegated_admin === 1)
    items.push({
      roleAssignmentId: `2${ord}2`,
      roleId: DELEGATED_ADMIN_ROLE_ID,
      assignedTo: user.id,
      assigneeType: 'user',
      scopeType: 'CUSTOMER',
    });
  return items;
}

function resource(assignment: Assignment): Record<string, unknown> {
  return withEtag({
    kind: KIND,
    ...assignment,
  });
}

function groupAssignment(entry: GroupRoleRow): Assignment {
  return {
    roleAssignmentId: `3${String(entry.id).padStart(10, '0')}`,
    roleId: entry.role_id,
    assignedTo: entry.group_id,
    assigneeType: 'group',
    scopeType: 'CUSTOMER',
  };
}

/** `roleAssignments.list`. Lists direct assignments and, with userKey, indirect group roles or a group's assignments. */
export function listRoleAssignments(call: Call): ApiResponse {
  const domain = domainOf(call);
  const query = call.request.query;
  const customerId = resolveCustomer(call, call.params.customer);
  const userKey = query.get('userKey');
  const includeIndirect = boolParam(call, 'includeIndirectRoleAssignments');
  const roleId = query.get('roleId');
  const maxResults = intParam(call, 'maxResults', {
    fallback: 100,
    min: 1,
    max: 200,
  });
  const hidden = call.overrides.hidden(customerId);
  const visible = (user: UserRow) =>
    !hidden.has(user.id) && !hidden.has(user.primary_email);
  let user: UserRow | undefined;
  let group: GroupRow | undefined;
  let selected: UserRow[];
  if (userKey) {
    user = findUser(domain.db, userKey);
    if (user) {
      if (!visible(user)) throw invalidArgument(call, 'Invalid Input: userKey');
      selected = [user];
    } else {
      group = findGroup(domain.db, userKey);
      if (!group || hidden.has(group.id) || hidden.has(group.email))
        throw invalidArgument(call, 'Invalid Input: userKey');
      selected = [];
    }
  } else {
    selected = rows<UserRow>(
      domain.db.prepare('SELECT * FROM users ORDER BY ord').all(),
    ).filter(visible);
  }
  const direct = selected
    .flatMap(directAssignments)
    .filter((item) => !roleId || item.roleId === roleId);
  const indirect = (
    includeIndirect && user ? indirectRolesFor(domain.db, user.id) : []
  ).filter((entry) => !roleId || entry.role_id === roleId);
  const groupEntries = (group ? rolesForGroup(domain.db, group.id) : []).filter(
    (entry) => !roleId || entry.role_id === roleId,
  );
  const items: Assignment[] = [
    ...direct,
    ...indirect.map((entry) => groupAssignment(entry)),
    ...groupEntries.map((entry) => groupAssignment(entry)),
  ];
  items.sort((a, b) =>
    a.roleAssignmentId < b.roleAssignmentId
      ? -1
      : a.roleAssignmentId > b.roleAssignmentId
        ? 1
        : 0,
  );
  const fp = fingerprint(call.request.path, query, domain.record.seededAt);
  const pageToken = query.get('pageToken');
  const emptyFirstPage =
    !pageToken &&
    direct.length === 0 &&
    indirect.some((entry) => entry.empty_first_page === 1);
  if (emptyFirstPage)
    return {
      status: 200,
      items: 0,
      body: withEtag({
        kind: LIST_KIND,
        nextPageToken: encodePageToken(fp, [0]),
      }),
    };
  let offset = 0;
  if (pageToken) {
    let cursor: (string | number)[];
    try {
      cursor = decodePageToken(pageToken, fp, 1);
    } catch {
      throw invalidArgument(call, 'Invalid Input: pageToken');
    }
    offset = Number(cursor[0]);
  }
  const page = items.slice(offset, offset + maxResults);
  const nextOffset = offset + page.length;
  const nextPageToken =
    items.length > nextOffset ? encodePageToken(fp, [nextOffset]) : undefined;
  const body: Record<string, unknown> = {
    kind: LIST_KIND,
    ...(page.length > 0 ? { items: page.map(resource) } : {}),
    ...(nextPageToken ? { nextPageToken } : {}),
  };
  return {
    status: 200,
    items: page.length,
    body: withEtag(body),
  };
}
