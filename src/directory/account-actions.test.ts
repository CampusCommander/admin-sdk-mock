import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { READ_SCOPES, SCOPES, WRITE_SCOPES } from '../auth/scopes.ts';
import { fakeClock } from '../clock.ts';
import { resolveConfig } from '../config/config.ts';
import type { OpenDomain } from '../http/types.ts';
import { createMock } from '../mock.ts';
import { parseFixtures } from '../seed/fixtures.ts';
import { seedDomain } from '../seed/seed.ts';
import { resolveSpec } from '../seed/spec.ts';
import { ensureDomain } from '../startup/ensure-domains.ts';
import { openDomainDb } from '../store/domain-db.ts';
import { hasTable, row } from '../store/sqlite.ts';
import { batchBody } from '../testing/batch.ts';
import { hashDatabase } from '../testing/db-hash.ts';
import {
  directoryClient,
  grantToken,
  startHarness,
  type DirectoryClient,
  type Harness,
  type HarnessResponse,
} from '../testing/harness.ts';

const NOW = Date.UTC(2026, 11, 23, 12);
const HASH_AT = Date.UTC(2026, 9, 9, 12);
const SPEC = {
  tier: 'empty',
  seed: 'signout',
  name: 'Account Actions District',
  primaryDomain: 'example.org',
};
const PRIMARY = 'example.org';
const ALIAS = 'k12.example.org';
const STUDENT = 'students.example.org';

const FIXTURES = {
  users: [
    {
      primaryEmail: `admin.two@${PRIMARY}`,
      givenName: 'Ada',
      familyName: 'Two',
      isAdmin: true,
    },
    {
      primaryEmail: `delegate@${PRIMARY}`,
      givenName: 'Dee',
      familyName: 'Legate',
      isDelegatedAdmin: true,
      aliases: [`deputy@${PRIMARY}`],
    },
    {
      primaryEmail: `plain@${PRIMARY}`,
      givenName: 'Pat',
      familyName: 'Plain',
      aliases: [`plain.alias@${PRIMARY}`],
    },
    {
      primaryEmail: `group.one@${PRIMARY}`,
      givenName: 'Gina',
      familyName: 'One',
    },
    {
      primaryEmail: `group.two@${PRIMARY}`,
      givenName: 'Gabe',
      familyName: 'Two',
    },
    {
      primaryEmail: `student@${STUDENT}`,
      givenName: 'Sam',
      familyName: 'Student',
    },
  ],
  groups: [
    {
      email: `role-one@${PRIMARY}`,
      members: [{ email: `group.one@${PRIMARY}` }],
    },
    {
      email: `role-two@${PRIMARY}`,
      aliases: [`role-two-alias@${PRIMARY}`],
      members: [{ email: `group.two@${PRIMARY}` }],
    },
    {
      email: `no-role@${PRIMARY}`,
    },
  ],
  roleAssignments: [
    { group: `role-one@${PRIMARY}`, roleId: '1003' },
    { group: `role-two@${PRIMARY}`, roleId: '1003', emptyFirstPage: true },
  ],
};

interface Part {
  contentId: string | undefined;
  status: number;
  body: string;
}

function partsOf(contentType: string, text: string): Part[] {
  const boundary = /boundary=([^;\s]+)/.exec(contentType)![1];
  return text
    .split(`--${boundary}`)
    .slice(1)
    .filter((section) => !section.startsWith('--'))
    .map((section) => {
      const body = section.replace(/^\r\n/, '');
      const outerEnd = body.indexOf('\r\n\r\n');
      const rest = body.slice(outerEnd + 4);
      const innerEnd = rest.indexOf('\r\n\r\n');
      return {
        contentId: /Content-ID: <([^>]+)>/.exec(body.slice(0, outerEnd))?.[1],
        status: Number(/^HTTP\/1\.1 (\d{3})/.exec(rest)![1]),
        body: rest.slice(innerEnd + 4).replace(/\r\n$/, ''),
      };
    });
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !predicate(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), 'The condition did not become true.');
}

interface Setup {
  harness: Harness;
  clock: ReturnType<typeof fakeClock>;
  domain: OpenDomain;
  signOutToken: string;
  signOutApi: DirectoryClient;
  rolesApi: DirectoryClient;
  userToken: string;
  userApi: DirectoryClient;
  id(email: string): string;
  groupId(email: string): string;
  batch(
    parts: { id: string; method: string; path: string }[],
    token: string,
  ): Promise<HarnessResponse>;
}

async function setup(t: import('node:test').TestContext): Promise<Setup> {
  const clock = fakeClock(NOW);
  const harness = await startHarness({
    clock,
    timing: { scale: 1, delays: false },
  });
  t.after(() => harness.close());
  const { domain } = harness.mock.domains.create(SPEC, NOW, {
    fixtures: {
      file: 'fixtures.json',
      data: parseFixtures(FIXTURES, 'fixtures.json'),
    },
  });
  const signOutToken = grantToken(harness, domain, SCOPES.userSecurity);
  const userToken = grantToken(harness, domain, READ_SCOPES);
  const rolesApi = directoryClient(
    harness,
    grantToken(harness, domain, [SCOPES.roleAssignment[1]]),
  );
  const id = (email: string) =>
    row<{ id: string }>(
      domain.db
        .prepare('SELECT id FROM users WHERE primary_email = ?')
        .get(email.toLowerCase()),
    )!.id;
  const groupId = (email: string) =>
    row<{ id: string }>(
      domain.db.prepare('SELECT id FROM groups WHERE email = ?').get(email),
    )!.id;
  return {
    harness,
    clock,
    domain,
    signOutToken,
    signOutApi: directoryClient(harness, signOutToken),
    rolesApi,
    userToken,
    userApi: directoryClient(harness, userToken),
    id,
    groupId,
    batch: (parts, token) =>
      harness.request({
        host: 'admin.googleapis.com',
        path: '/batch/admin/directory_v1',
        method: 'POST',
        token,
        headers: { 'content-type': 'multipart/mixed; boundary=batch' },
        body: batchBody(parts),
      }),
  };
}

test('users.signOut answers 204 for an ID, a primary email, or an alias', async (t) => {
  const { signOutApi, userApi, id } = await setup(t);
  const email = `plain@${PRIMARY}`;
  const before = (await userApi('GET', `/users/${id(email)}`)).json();
  for (const key of [id(email), email, `plain.alias@${PRIMARY}`]) {
    const response = await signOutApi(
      'POST',
      `/users/${encodeURIComponent(key)}/signOut`,
    );
    assert.equal(response.status, 204, key);
    assert.equal(response.text, '', key);
  }
  const after = (await userApi('GET', `/users/${id(email)}`)).json();
  assert.deepEqual(after, before);
  for (const missing of [`missing@${PRIMARY}`, '100000000000000000009']) {
    const response = await signOutApi(
      'POST',
      `/users/${encodeURIComponent(missing)}/signOut`,
    );
    assert.equal(response.status, 404, missing);
  }
});

test('users.signOut works as a batch part and fails only the missing part', async (t) => {
  const { signOutApi, userApi, id, batch, signOutToken, domain } =
    await setup(t);
  const email = `plain@${PRIMARY}`;
  const before = (await userApi('GET', `/users/${id(email)}`)).json();
  const response = await batch(
    [
      {
        id: 'out',
        method: 'POST',
        path: `/admin/directory/v1/users/${id(email)}/signOut`,
      },
      {
        id: 'missing',
        method: 'POST',
        path: `/admin/directory/v1/users/100000000000000000009/signOut`,
      },
    ],
    signOutToken,
  );
  assert.equal(response.status, 200);
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.deepEqual(
    parts.map((part) => [part.contentId, part.status]),
    [
      ['response-out', 204],
      ['response-missing', 404],
    ],
  );
  assert.equal(parts[0].body, '');
  const after = (await userApi('GET', `/users/${id(email)}`)).json();
  assert.deepEqual(after, before);
  const check = await signOutApi(
    'POST',
    `/users/${encodeURIComponent(email)}/signOut`,
  );
  assert.equal(check.status, 204);
  assert.equal(domain.spec.primaryDomain, PRIMARY);
});

test('users.signOut accepts the security scope alone, direct and in a batch', async (t) => {
  const { harness, domain, signOutApi, batch, id } = await setup(t);
  const email = `plain@${PRIMARY}`;
  const wrong = grantToken(harness, domain, WRITE_SCOPES.user);
  const wrongApi = directoryClient(harness, wrong);
  const direct = await wrongApi('POST', `/users/${id(email)}/signOut`);
  assert.equal(direct.status, 403);
  const response = await batch(
    [
      {
        id: 'out',
        method: 'POST',
        path: `/admin/directory/v1/users/${id(email)}/signOut`,
      },
    ],
    wrong,
  );
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 403);
  const accepted = await signOutApi('POST', `/users/${id(email)}/signOut`);
  assert.equal(accepted.status, 204);
});

test('roleAssignments.list requires a role scope, direct and in a batch', async (t) => {
  const { harness, domain, rolesApi, batch } = await setup(t);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const wrong = grantToken(harness, domain, WRITE_SCOPES.user);
  const wrongApi = directoryClient(harness, wrong);
  assert.equal((await wrongApi('GET', path)).status, 403);
  const response = await batch(
    [
      {
        id: 'roles',
        method: 'GET',
        path: `/admin/directory/v1${path}`,
      },
    ],
    wrong,
  );
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 403);
  assert.equal((await rolesApi('GET', path)).status, 200);
  const full = directoryClient(
    harness,
    grantToken(harness, domain, [SCOPES.roleAssignment[0]]),
  );
  assert.equal((await full('GET', path)).status, 200);
});

test('roleAssignments.list reports direct assignments that agree with both flags', async (t) => {
  const { domain, rolesApi, userApi, id } = await setup(t);
  const admin = `admin@${PRIMARY}`;
  const adminTwo = `admin.two@${PRIMARY}`;
  const delegate = `delegate@${PRIMARY}`;
  const plain = `plain@${PRIMARY}`;
  const path = `/customer/${domain.customerId}/roleassignments`;
  const response = await rolesApi('GET', path);
  assert.equal(response.status, 200);
  const body = response.json();
  assert.equal(body.kind, 'admin#directory#roleAssignments');
  const items = body.items as Record<string, unknown>[];
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.roleId).sort(), [
    '1001',
    '1001',
    '1002',
  ]);
  for (const item of items) {
    assert.equal(item.kind, 'admin#directory#roleAssignment');
    assert.equal(item.assigneeType, 'user');
    assert.equal(item.scopeType, 'CUSTOMER');
    assert.match(String(item.roleAssignmentId), /^\d+$/);
    assert.equal(typeof item.etag, 'string');
  }
  const byUser = new Map(items.map((item) => [item.assignedTo, item]));
  for (const email of [admin, adminTwo, delegate]) {
    const user = (await userApi('GET', `/users/${id(email)}`)).json();
    const item = byUser.get(id(email));
    assert.ok(item, email);
    if (email === delegate) {
      assert.equal(user.isAdmin, false);
      assert.equal(user.isDelegatedAdmin, true);
      assert.equal(item!.roleId, '1002');
    } else {
      assert.equal(user.isAdmin, true);
      assert.equal(user.isDelegatedAdmin, false);
      assert.equal(item!.roleId, '1001');
    }
  }
  assert.equal(byUser.has(id(plain)), false);
  const plainUser = (await userApi('GET', `/users/${id(plain)}`)).json();
  assert.equal(plainUser.isAdmin, false);
  assert.equal(plainUser.isDelegatedAdmin, false);
  for (const key of [id(delegate), delegate, `deputy@${PRIMARY}`]) {
    const one = await rolesApi('GET', '/customer/my_customer/roleassignments', {
      query: { userKey: key },
    });
    assert.equal(one.status, 200, key);
    assert.deepEqual(
      one.json().items.map((item: Record<string, unknown>) => item.roleId),
      ['1002'],
      key,
    );
  }
  const filtered = await rolesApi('GET', path, {
    query: { roleId: '1002' },
  });
  assert.deepEqual(
    filtered.json().items.map((item: Record<string, unknown>) => item.roleId),
    ['1002'],
  );
  const noMatch = await rolesApi('GET', path, {
    query: { roleId: '9999' },
  });
  assert.deepEqual(noMatch.json().items ?? [], []);
});

test('a role through a group appears only with includeIndirectRoleAssignments', async (t) => {
  const { domain, rolesApi, userApi, id, groupId } = await setup(t);
  const one = id(`group.one@${PRIMARY}`);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const without = await rolesApi('GET', path, { query: { userKey: one } });
  assert.equal(without.status, 200);
  assert.deepEqual(without.json().items ?? [], []);
  const explicitFalse = await rolesApi('GET', path, {
    query: { userKey: one, includeIndirectRoleAssignments: 'false' },
  });
  assert.deepEqual(explicitFalse.json().items ?? [], []);
  const withFlag = await rolesApi('GET', path, {
    query: { userKey: one, includeIndirectRoleAssignments: 'true' },
  });
  assert.equal(withFlag.status, 200);
  const items = withFlag.json().items as Record<string, unknown>[];
  assert.equal(items.length, 1);
  assert.equal(items[0].roleId, '1003');
  assert.equal(items[0].assigneeType, 'group');
  assert.equal(items[0].assignedTo, groupId(`role-one@${PRIMARY}`));
  assert.equal(items[0].scopeType, 'CUSTOMER');
  const user = (await userApi('GET', `/users/${one}`)).json();
  assert.equal(user.isAdmin, false);
  assert.equal(user.isDelegatedAdmin, false);
  const all = await rolesApi('GET', path, {
    query: { includeIndirectRoleAssignments: 'true' },
  });
  const allItems = all.json().items as Record<string, unknown>[];
  assert.equal(allItems.length, 3);
  assert.equal(
    allItems.some((item) => item.roleId === '1003'),
    false,
  );
});

test('the second group-role user gets an empty first page and the role on page two', async (t) => {
  const { domain, rolesApi, userApi, id, groupId } = await setup(t);
  const two = id(`group.two@${PRIMARY}`);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const query = { userKey: two, includeIndirectRoleAssignments: 'true' };
  const first = await rolesApi('GET', path, { query });
  assert.equal(first.status, 200);
  const firstBody = first.json();
  assert.deepEqual(firstBody.items ?? [], []);
  assert.equal(typeof firstBody.nextPageToken, 'string');
  assert.ok(firstBody.nextPageToken.length > 0);
  const second = await rolesApi('GET', path, {
    query: { ...query, pageToken: firstBody.nextPageToken },
  });
  assert.equal(second.status, 200);
  const secondBody = second.json();
  assert.equal(secondBody.nextPageToken, undefined);
  const items = secondBody.items as Record<string, unknown>[];
  assert.equal(items.length, 1);
  assert.equal(items[0].roleId, '1003');
  assert.equal(items[0].assigneeType, 'group');
  assert.equal(items[0].assignedTo, groupId(`role-two@${PRIMARY}`));
  const user = (await userApi('GET', `/users/${two}`)).json();
  assert.equal(user.isAdmin, false);
  assert.equal(user.isDelegatedAdmin, false);
});

test('roleAssignments.list resolves a group key and returns its assignments', async (t) => {
  const { harness, domain, rolesApi, batch, groupId } = await setup(t);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const roleOne = groupId(`role-one@${PRIMARY}`);
  const roleTwo = groupId(`role-two@${PRIMARY}`);
  const noRole = groupId(`no-role@${PRIMARY}`);
  for (const key of [roleOne, `role-one@${PRIMARY}`]) {
    for (const includeIndirectRoleAssignments of [undefined, 'true']) {
      const response = await rolesApi('GET', path, {
        query: {
          userKey: key,
          ...(includeIndirectRoleAssignments
            ? { includeIndirectRoleAssignments }
            : {}),
        },
      });
      assert.equal(response.status, 200, key);
      const body = response.json();
      const items = (body.items ?? []) as Record<string, unknown>[];
      assert.deepEqual(
        items.map((item) => [
          item.roleId,
          item.assigneeType,
          item.assignedTo,
          item.scopeType,
        ]),
        [['1003', 'group', roleOne, 'CUSTOMER']],
        key,
      );
      assert.equal(body.nextPageToken, undefined, key);
    }
  }
  for (const key of [
    roleTwo,
    `role-two@${PRIMARY}`,
    `role-two-alias@${PRIMARY}`,
  ]) {
    const response = await rolesApi('GET', path, { query: { userKey: key } });
    assert.equal(response.status, 200, key);
    const items = (response.json().items ?? []) as Record<string, unknown>[];
    assert.deepEqual(
      items.map((item) => [item.roleId, item.assigneeType, item.assignedTo]),
      [['1003', 'group', roleTwo]],
      key,
    );
  }
  const filtered = await rolesApi('GET', path, {
    query: { userKey: roleOne, roleId: '1004' },
  });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.json().items ?? [], []);
  assert.equal(filtered.json().nextPageToken, undefined);
  for (const key of [noRole, `no-role@${PRIMARY}`]) {
    const response = await rolesApi('GET', path, { query: { userKey: key } });
    assert.equal(response.status, 200, key);
    assert.deepEqual(response.json().items ?? [], [], key);
    assert.equal(response.json().nextPageToken, undefined, key);
  }
  const missing = await rolesApi('GET', path, {
    query: { userKey: `missing-group@${PRIMARY}` },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json().error.message, 'Invalid Input: userKey');
  const roleToken = grantToken(harness, domain, [SCOPES.roleAssignment[1]]);
  const response = await batch(
    [
      {
        id: 'group',
        method: 'GET',
        path: `/admin/directory/v1${path}?userKey=${roleOne}`,
      },
      {
        id: 'email',
        method: 'GET',
        path: `/admin/directory/v1${path}?userKey=${encodeURIComponent(`role-one@${PRIMARY}`)}`,
      },
      {
        id: 'empty',
        method: 'GET',
        path: `/admin/directory/v1${path}?userKey=${noRole}`,
      },
      {
        id: 'missing',
        method: 'GET',
        path: `/admin/directory/v1${path}?userKey=${encodeURIComponent(`missing-group@${PRIMARY}`)}`,
      },
    ],
    roleToken,
  );
  assert.equal(response.status, 200);
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.deepEqual(
    parts.map((part) => [part.contentId, part.status]),
    [
      ['response-group', 200],
      ['response-email', 200],
      ['response-empty', 200],
      ['response-missing', 400],
    ],
  );
  for (const part of parts.slice(0, 2)) {
    const body = JSON.parse(part.body) as Record<string, unknown>;
    const items = body.items as Record<string, unknown>[];
    assert.equal(items.length, 1);
    assert.equal(items[0].roleId, '1003');
    assert.equal(items[0].assigneeType, 'group');
    assert.equal(items[0].assignedTo, roleOne);
  }
  const emptyBody = JSON.parse(parts[2].body) as Record<string, unknown>;
  assert.deepEqual(emptyBody.items ?? [], []);
  const missingBody = JSON.parse(parts[3].body) as Record<string, unknown>;
  assert.equal(
    (missingBody.error as Record<string, unknown>).message,
    'Invalid Input: userKey',
  );
  harness.mock.faults.add(domain.customerId, {
    kind: 'remove-entity',
    entityId: roleOne,
  });
  const hiddenById = await rolesApi('GET', path, {
    query: { userKey: roleOne },
  });
  assert.equal(hiddenById.status, 400);
  assert.equal(hiddenById.json().error.message, 'Invalid Input: userKey');
  harness.mock.faults.add(domain.customerId, {
    kind: 'remove-entity',
    entityId: `role-one@${PRIMARY}`,
  });
  const hiddenByEmail = await rolesApi('GET', path, {
    query: { userKey: roleOne },
  });
  assert.equal(hiddenByEmail.status, 400);
  assert.equal(hiddenByEmail.json().error.message, 'Invalid Input: userKey');
  harness.mock.faults.clear(domain.customerId);
});

test('groups.delete removes a role-bearing group directly and in a batch', async (t) => {
  const { harness, domain, rolesApi, batch, id, groupId } = await setup(t);
  const writer = grantToken(harness, domain, WRITE_SCOPES.group);
  const writeApi = directoryClient(harness, writer);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const indirect = async (userId: string) => {
    const response = await rolesApi('GET', path, {
      query: { userKey: userId, includeIndirectRoleAssignments: 'true' },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const roleOne = groupId(`role-one@${PRIMARY}`);
  const roleOneUser = id(`group.one@${PRIMARY}`);
  assert.deepEqual(
    ((await indirect(roleOneUser)).items as Record<string, unknown>[]).map(
      (item) => item.roleId,
    ),
    ['1003'],
  );
  const deleted = await writeApi(
    'DELETE',
    `/groups/${encodeURIComponent(`role-one@${PRIMARY}`)}`,
  );
  assert.equal(deleted.status, 204, deleted.text);
  assert.equal(deleted.text, '');
  assert.equal(
    (
      await writeApi(
        'GET',
        `/groups/${encodeURIComponent(`role-one@${PRIMARY}`)}`,
      )
    ).status,
    404,
  );
  assert.equal(
    row<{ n: number }>(
      domain.db
        .prepare('SELECT count(*) AS n FROM group_roles WHERE group_id = ?')
        .get(roleOne),
    )!.n,
    0,
  );
  const after = await indirect(roleOneUser);
  assert.deepEqual(after.items ?? [], []);
  assert.equal(after.nextPageToken, undefined);
  const roleTwo = groupId(`role-two@${PRIMARY}`);
  const roleTwoUser = id(`group.two@${PRIMARY}`);
  const response = await batch(
    [
      {
        id: 'delete',
        method: 'DELETE',
        path: `/admin/directory/v1/groups/${encodeURIComponent(`role-two@${PRIMARY}`)}`,
      },
    ],
    writer,
  );
  assert.equal(response.status, 200);
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.deepEqual(
    parts.map((part) => [part.contentId, part.status]),
    [['response-delete', 204]],
  );
  assert.equal(parts[0].body, '');
  assert.equal(
    row<{ n: number }>(
      domain.db
        .prepare('SELECT count(*) AS n FROM group_roles WHERE group_id = ?')
        .get(roleTwo),
    )!.n,
    0,
  );
  assert.equal(
    row(domain.db.prepare('SELECT id FROM groups WHERE id = ?').get(roleTwo)),
    undefined,
  );
  const afterBatch = await indirect(roleTwoUser);
  assert.deepEqual(afterBatch.items ?? [], []);
  assert.equal(afterBatch.nextPageToken, undefined);
  const plain = await writeApi(
    'DELETE',
    `/groups/${encodeURIComponent(`no-role@${PRIMARY}`)}`,
  );
  assert.equal(plain.status, 204, plain.text);
  assert.equal(plain.text, '');
});

test('roleAssignments.list pages direct assignments and rejects bad parameters', async (t) => {
  const { harness, domain, rolesApi, id } = await setup(t);
  const adminTwo = id(`admin.two@${PRIMARY}`);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const seen: string[] = [];
  let token: string | undefined;
  let pages = 0;
  for (;;) {
    const response = await rolesApi('GET', path, {
      query: {
        maxResults: 1,
        ...(token === undefined ? {} : { pageToken: token }),
      },
    });
    assert.equal(response.status, 200);
    const body = response.json();
    seen.push(
      ...(body.items as Record<string, unknown>[]).map((item) =>
        String(item.roleAssignmentId),
      ),
    );
    token = body.nextPageToken;
    pages++;
    if (token === undefined) break;
    assert.ok(pages < 10);
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 3);
  for (const query of [
    { maxResults: 0 },
    { maxResults: 201 },
    { maxResults: 'abc' },
  ]) {
    const response = await rolesApi('GET', path, { query });
    assert.equal(response.status, 400, JSON.stringify(query));
  }
  const badToken = await rolesApi('GET', path, {
    query: { pageToken: 'garbage' },
  });
  assert.equal(badToken.status, 400);
  assert.equal(badToken.json().error.message, 'Invalid Input: pageToken');
  const badFlag = await rolesApi('GET', path, {
    query: { includeIndirectRoleAssignments: 'yes' },
  });
  assert.equal(badFlag.status, 400);
  assert.equal(
    badFlag.json().error.message,
    "Invalid value 'yes' for includeIndirectRoleAssignments.",
  );
  const missing = await rolesApi('GET', path, {
    query: { userKey: `missing@${PRIMARY}` },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json().error.message, 'Invalid Input: userKey');
  const other = await rolesApi('GET', '/customer/other/roleassignments');
  assert.equal(other.status, 400);
  const first = await rolesApi('GET', path, { query: { maxResults: 1 } });
  const cross = await rolesApi('GET', path, {
    query: {
      userKey: adminTwo,
      maxResults: 1,
      pageToken: first.json().nextPageToken,
    },
  });
  assert.equal(cross.status, 400);
  harness.mock.faults.add(domain.customerId, {
    kind: 'remove-entity',
    entityId: `delegate@${PRIMARY}`,
  });
  const hiddenList = await rolesApi('GET', path);
  assert.equal((hiddenList.json().items as unknown[]).length, 2);
  const hiddenOne = await rolesApi('GET', path, {
    query: { userKey: `delegate@${PRIMARY}` },
  });
  assert.equal(hiddenOne.status, 400);
  harness.mock.faults.clear(domain.customerId);
});

test('a status fault applies to users.signOut directly and in a batch', async (t) => {
  const { harness, domain, signOutApi, signOutToken, batch, id } =
    await setup(t);
  const path = `/users/${id(`plain@${PRIMARY}`)}/signOut`;
  harness.mock.faults.add(domain.customerId, {
    kind: 'status',
    method: 'directory.users.signOut',
    status: 503,
    reason: 'backendError',
    count: 2,
  });
  const direct = await signOutApi('POST', path);
  assert.equal(direct.status, 503);
  const response = await batch(
    [
      {
        id: 'out',
        method: 'POST',
        path: `/admin/directory/v1${path}`,
      },
    ],
    signOutToken,
  );
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 503);
  const after = await signOutApi('POST', path);
  assert.equal(after.status, 204);
});

test('a hang fault holds users.signOut directly and inside a batch', async (t) => {
  const { harness, domain, clock, signOutApi, signOutToken, batch, id } =
    await setup(t);
  const path = `/users/${id(`plain@${PRIMARY}`)}/signOut`;
  harness.mock.faults.add(domain.customerId, {
    kind: 'hang',
    method: 'directory.users.signOut',
    ms: 5000,
    count: 1,
  });
  let directSettled = false;
  const direct = signOutApi('POST', path).then((response) => {
    directSettled = true;
    return response;
  });
  await until(() => clock.pending() > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(directSettled, false);
  await clock.advance(5000);
  assert.equal((await direct).status, 204);
  harness.mock.faults.add(domain.customerId, {
    kind: 'hang',
    method: 'directory.users.signOut',
    ms: 5000,
    count: 1,
  });
  let batchSettled = false;
  const pending = batch(
    [
      {
        id: 'out',
        method: 'POST',
        path: `/admin/directory/v1${path}`,
      },
    ],
    signOutToken,
  ).then((response) => {
    batchSettled = true;
    return response;
  });
  await until(() => clock.pending() > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(batchSettled, false);
  await clock.advance(5000);
  const response = await pending;
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 204);
  assert.equal(parts[0].body, '');
});

test('status and hang faults apply to roleAssignments.list', async (t) => {
  const { harness, domain, clock, rolesApi, batch } = await setup(t);
  const path = `/customer/${domain.customerId}/roleassignments`;
  const rolesToken = grantToken(harness, domain, [SCOPES.roleAssignment[1]]);
  harness.mock.faults.add(domain.customerId, {
    kind: 'status',
    method: 'directory.roleAssignments.list',
    status: 500,
    reason: 'backendError',
    count: 2,
  });
  assert.equal((await rolesApi('GET', path)).status, 500);
  const response = await batch(
    [
      {
        id: 'roles',
        method: 'GET',
        path: `/admin/directory/v1${path}`,
      },
    ],
    rolesToken,
  );
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 500);
  harness.mock.faults.add(domain.customerId, {
    kind: 'hang',
    method: 'directory.roleAssignments.list',
    ms: 5000,
    count: 2,
  });
  let directSettled = false;
  const direct = rolesApi('GET', path).then((answer) => {
    directSettled = true;
    return answer;
  });
  await until(() => clock.pending() > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(directSettled, false);
  await clock.advance(5000);
  assert.equal((await direct).status, 200);
  let batchSettled = false;
  const pending = batch(
    [
      {
        id: 'roles',
        method: 'GET',
        path: `/admin/directory/v1${path}`,
      },
    ],
    rolesToken,
  ).then((answer) => {
    batchSettled = true;
    return answer;
  });
  await until(() => clock.pending() > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(batchSettled, false);
  await clock.advance(5000);
  const hung = await pending;
  const hungParts = partsOf(String(hung.headers['content-type']), hung.text);
  assert.equal(hungParts[0].status, 200);
});

test('nonEditableAliases appears on users.get, users.list, batch parts, and fields', async (t) => {
  const { userApi, userToken, batch, id } = await setup(t);
  const plain = `plain@${PRIMARY}`;
  const plainId = id(plain);
  const student = `student@${STUDENT}`;
  const studentId = id(student);
  const got = await userApi('GET', `/users/${plainId}`);
  assert.equal(got.status, 200);
  assert.deepEqual(got.json().nonEditableAliases, [`plain@${ALIAS}`]);
  const studentGot = await userApi('GET', `/users/${studentId}`);
  assert.equal('nonEditableAliases' in studentGot.json(), false);
  const list = await userApi('GET', '/users', {
    query: { customer: 'my_customer', maxResults: 500 },
  });
  const listed = list.json().users as Record<string, unknown>[];
  const listedPlain = listed.find((user) => user.id === plainId)!;
  assert.deepEqual(listedPlain.nonEditableAliases, [`plain@${ALIAS}`]);
  const listedStudent = listed.find((user) => user.id === studentId)!;
  assert.equal('nonEditableAliases' in listedStudent, false);
  const masked = await userApi('GET', `/users/${plainId}`, {
    query: { fields: 'id,nonEditableAliases' },
  });
  assert.deepEqual(Object.keys(masked.json()).sort(), [
    'id',
    'nonEditableAliases',
  ]);
  assert.deepEqual(masked.json().nonEditableAliases, [`plain@${ALIAS}`]);
  const idOnly = await userApi('GET', `/users/${plainId}`, {
    query: { fields: 'id' },
  });
  assert.deepEqual(Object.keys(idOnly.json()), ['id']);
  const studentMasked = await userApi('GET', `/users/${studentId}`, {
    query: { fields: 'id,nonEditableAliases' },
  });
  assert.deepEqual(Object.keys(studentMasked.json()), ['id']);
  const listMasked = await userApi('GET', '/users', {
    query: {
      customer: 'my_customer',
      maxResults: 500,
      fields: 'users(id,nonEditableAliases)',
    },
  });
  const maskedUsers = listMasked.json().users as Record<string, unknown>[];
  assert.deepEqual(
    Object.keys(maskedUsers.find((user) => user.id === plainId)!).sort(),
    ['id', 'nonEditableAliases'],
  );
  assert.deepEqual(
    Object.keys(maskedUsers.find((user) => user.id === studentId)!),
    ['id'],
  );
  const response = await batch(
    [
      {
        id: 'get',
        method: 'GET',
        path: `/admin/directory/v1/users/${plainId}`,
      },
      {
        id: 'list',
        method: 'GET',
        path: `/admin/directory/v1/users?customer=my_customer&maxResults=500`,
      },
      {
        id: 'masked',
        method: 'GET',
        path: `/admin/directory/v1/users/${plainId}?fields=id,nonEditableAliases`,
      },
    ],
    userToken,
  );
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts[0].status, 200);
  assert.equal(parts[1].status, 200);
  assert.equal(parts[2].status, 200);
  const maskedPart = JSON.parse(parts[2].body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(maskedPart).sort(), [
    'id',
    'nonEditableAliases',
  ]);
  assert.deepEqual(maskedPart.nonEditableAliases, [`plain@${ALIAS}`]);
  assert.deepEqual(JSON.parse(parts[0].body).nonEditableAliases, [
    `plain@${ALIAS}`,
  ]);
  const batchUsers = JSON.parse(parts[1].body).users as Record<
    string,
    unknown
  >[];
  assert.deepEqual(
    batchUsers.find((user) => user.id === plainId)!.nonEditableAliases,
    [`plain@${ALIAS}`],
  );
  assert.equal(
    'nonEditableAliases' in batchUsers.find((user) => user.id === studentId)!,
    false,
  );
});

test('a seed and fixture file without roleAssignments keep the rows of 0.6.0', () => {
  const db = openDomainDb(':memory:');
  seedDomain(db, resolveSpec({ tier: 'empty', seed: 'hash-empty' }), HASH_AT);
  assert.equal(
    hashDatabase(db),
    '2273687e97315bf97da0c13464f79353ee5e758734d9ae7eaa86c0075684d549',
  );
  assert.equal(hasTable(db, 'group_roles'), false);
  assert.equal(hasTable(db, 'user_sign_outs'), false);
  const dir = mkdtempSync(join(tmpdir(), 'hash-fixtures-'));
  const mock = createMock({
    dataDir: join(dir, 'data'),
    timing: { scale: 1, delays: false },
  });
  try {
    const fixtures = parseFixtures(
      {
        users: [
          {
            primaryEmail: 'ada@hash-district.test',
            givenName: 'Ada',
            familyName: 'Lovelace',
          },
        ],
      },
      'fixtures.json',
    );
    assert.equal('roleAssignments' in fixtures, false);
    const { domain } = mock.domains.create(
      { tier: 'empty', seed: 'hash-fixtures', name: 'Hash District' },
      HASH_AT,
      { fixtures: { file: 'fixtures.json', data: fixtures } },
    );
    assert.equal(hasTable(domain.db, 'group_roles'), false);
    assert.equal(hasTable(domain.db, 'user_sign_outs'), false);
    const stored = row<{ value: string }>(
      domain.db.prepare("SELECT value FROM meta WHERE key = 'fixtures'").get(),
    )!;
    assert.deepEqual(Object.keys(JSON.parse(stored.value)), [
      'orgUnits',
      'users',
      'devices',
      'groups',
    ]);
  } finally {
    mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a 0.6.0 data directory kept with onStart keep serves the new routes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keep-060-'));
  const dataDir = join(dir, 'data');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const spec = { tier: 'empty', seed: 'kept', name: 'Kept District' };
  const primary = 'kept-district.test';
  writeFileSync(
    join(dir, 'fixtures.json'),
    JSON.stringify({
      users: [
        {
          primaryEmail: `ada@${primary}`,
          givenName: 'Ada',
          familyName: 'Lovelace',
        },
      ],
      groups: [{ email: `team@${primary}` }],
    }),
  );
  const entry = resolveConfig({
    cwd: dir,
    file: {
      dataDir,
      domains: [{ spec, fixtures: 'fixtures.json', onStart: 'keep' }],
    },
  }).domains[0];
  const seedMock = createMock({
    dataDir,
    timing: { scale: 1, delays: false },
  });
  const first = ensureDomain(seedMock, entry, 0, {}, NOW);
  assert.equal(first.action, 'created');
  const seeded = seedMock.domains.get(first.customerId)!;
  assert.equal(hasTable(seeded.db, 'group_roles'), false);
  assert.equal(hasTable(seeded.db, 'user_sign_outs'), false);
  seedMock.close();
  const clock = fakeClock(NOW + 60_000);
  const harness = await startHarness({
    dataDir,
    clock,
    timing: { scale: 1, delays: false },
  });
  t.after(() => harness.close());
  const kept = ensureDomain(harness.mock, entry, 0, {}, NOW + 60_000);
  assert.equal(kept.action, 'kept');
  const domain = harness.mock.domains.get(kept.customerId)!;
  const admin = `admin@${primary}`;
  const signApi = directoryClient(
    harness,
    grantToken(harness, domain, SCOPES.userSecurity),
  );
  const rolesApi = directoryClient(
    harness,
    grantToken(harness, domain, [SCOPES.roleAssignment[1]]),
  );
  const userApi = directoryClient(
    harness,
    grantToken(harness, domain, READ_SCOPES),
  );
  const signed = await signApi(
    'POST',
    `/users/${encodeURIComponent(admin)}/signOut`,
  );
  assert.equal(signed.status, 204);
  const roles = await rolesApi(
    'GET',
    `/customer/${domain.customerId}/roleassignments`,
    { query: { userKey: admin } },
  );
  assert.equal(roles.status, 200);
  const items = roles.json().items as Record<string, unknown>[];
  assert.equal(items.length, 1);
  assert.equal(items[0].roleId, '1001');
  assert.equal(
    items[0].assignedTo,
    (await userApi('GET', `/users/${admin}`)).json().id,
  );
  const user = await userApi('GET', `/users/${admin}`);
  assert.deepEqual(user.json().nonEditableAliases, [
    `admin@${domain.spec.aliasDomain}`,
  ]);
  const keptGroupRoles = await rolesApi(
    'GET',
    `/customer/${domain.customerId}/roleassignments`,
    { query: { userKey: `team@${primary}` } },
  );
  assert.equal(keptGroupRoles.status, 200);
  assert.deepEqual(keptGroupRoles.json().items ?? [], []);
});
