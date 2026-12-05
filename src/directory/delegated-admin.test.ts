import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { READ_SCOPES, READ_WRITE_SCOPES } from '../auth/scopes.ts';
import { fakeClock } from '../clock.ts';
import type { OpenDomain } from '../http/types.ts';
import { parseFixtures } from '../seed/fixtures.ts';
import { row } from '../store/sqlite.ts';
import { batchBody } from '../testing/batch.ts';
import {
  directoryClient,
  grantToken,
  startHarness,
  type DirectoryClient,
  type Harness,
} from '../testing/harness.ts';

const NOW = Date.UTC(2026, 9, 9, 12);
const SPEC = { tier: 'empty', seed: 'delegated', name: 'Delegated District' };
const PRIMARY = 'delegated-district.test';
/** The default search delay, which hides a deleted user from a list. */
const D = 300_000;

const FIXTURES = {
  users: [
    {
      primaryEmail: `delegate@${PRIMARY}`,
      givenName: 'Dee',
      familyName: 'Legate',
      isDelegatedAdmin: true,
    },
    {
      primaryEmail: `both@${PRIMARY}`,
      givenName: 'Bea',
      familyName: 'Admin',
      isAdmin: true,
      isDelegatedAdmin: true,
    },
    {
      primaryEmail: `plain@${PRIMARY}`,
      givenName: 'Pat',
      familyName: 'Plain',
    },
  ],
};

interface Part {
  contentId: string | undefined;
  status: number;
  body: string;
}

/** Split a multipart batch response into its parts. */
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

interface Setup {
  harness: Harness;
  clock: ReturnType<typeof fakeClock>;
  domain: OpenDomain;
  read: DirectoryClient;
  write: DirectoryClient;
  readToken: string;
  id(email: string): string;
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
  const readToken = grantToken(harness, domain, READ_SCOPES);
  const id = (email: string) =>
    row<{ id: string }>(
      domain.db
        .prepare('SELECT id FROM users WHERE primary_email = ?')
        .get(email),
    )!.id;
  return {
    harness,
    clock,
    domain,
    read: directoryClient(harness, readToken),
    write: directoryClient(
      harness,
      grantToken(harness, domain, READ_WRITE_SCOPES),
    ),
    readToken,
    id,
  };
}

interface Flagged {
  id: string;
  primaryEmail: string;
  isAdmin: boolean;
  isDelegatedAdmin: boolean;
}

test('a fixture user answers isDelegatedAdmin in the list and the get', async (t) => {
  const { read, id } = await setup(t);
  const response = await read('GET', '/users', {
    query: { customer: 'my_customer', maxResults: 500 },
  });
  assert.equal(response.status, 200, response.text);
  const users = response.json().users as Flagged[];
  const find = (email: string) => users.find((user) => user.id === id(email))!;
  assert.equal(find(`delegate@${PRIMARY}`).isAdmin, false);
  assert.equal(find(`delegate@${PRIMARY}`).isDelegatedAdmin, true);
  assert.equal(find(`both@${PRIMARY}`).isAdmin, true);
  assert.equal(find(`both@${PRIMARY}`).isDelegatedAdmin, true);
  assert.equal(find(`plain@${PRIMARY}`).isAdmin, false);
  assert.equal(find(`plain@${PRIMARY}`).isDelegatedAdmin, false);

  for (const email of [`delegate@${PRIMARY}`, `both@${PRIMARY}`]) {
    const one = await read('GET', `/users/${id(email)}`);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.json().isDelegatedAdmin, true, email);
  }
  const plain = await read('GET', `/users/${id(`plain@${PRIMARY}`)}`);
  assert.equal(plain.json().isDelegatedAdmin, false);
});

test('a batch part answers isDelegatedAdmin', async (t) => {
  const { harness, readToken, id } = await setup(t);
  const response = await harness.request({
    host: 'www.googleapis.com',
    path: '/batch/admin/directory_v1',
    method: 'POST',
    token: readToken,
    headers: { 'content-type': 'multipart/mixed; boundary=batch' },
    body: batchBody([
      {
        id: 'delegate',
        method: 'GET',
        path: `/admin/directory/v1/users/${id(`delegate@${PRIMARY}`)}`,
      },
    ]),
  });
  assert.equal(response.status, 200, response.text);
  const parts = partsOf(
    String(response.headers['content-type']),
    response.text,
  );
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, 200);
  assert.equal(JSON.parse(parts[0].body).isDelegatedAdmin, true);
});

test('the showDeleted list keeps isDelegatedAdmin, and an undelete keeps it', async (t) => {
  const { clock, read, write, id } = await setup(t);
  const target = id(`delegate@${PRIMARY}`);
  assert.equal((await write('DELETE', `/users/${target}`)).status, 204);
  await clock.advance(D);
  const listed = await read('GET', '/users', {
    query: { customer: 'my_customer', showDeleted: 'true' },
  });
  assert.equal(listed.status, 200, listed.text);
  const entry = (listed.json().users as Flagged[]).find(
    (user) => user.id === target,
  )!;
  assert.equal(entry.isAdmin, false);
  assert.equal(entry.isDelegatedAdmin, true);
  assert.equal(
    (await write('POST', `/users/${target}/undelete`, { body: {} })).status,
    204,
  );
  const restored = await read('GET', `/users/${target}`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json().isDelegatedAdmin, true);
});

test('a delegated admin gets no admin access', async (t) => {
  const { harness, domain } = await setup(t);
  const token = grantToken(harness, domain, READ_SCOPES, `delegate@${PRIMARY}`);
  const response = await harness.request({
    host: 'admin.googleapis.com',
    path: '/admin/directory/v1/users',
    token,
    query: { customer: 'my_customer' },
  });
  assert.equal(response.status, 403, response.text);
});

test('makeAdmin writes isAdmin only and keeps isDelegatedAdmin', async (t) => {
  const { read, write, id } = await setup(t);
  const target = id(`delegate@${PRIMARY}`);
  const make = (status: boolean) =>
    write('POST', `/users/${target}/makeAdmin`, { body: { status } });
  assert.equal((await make(true)).status, 204);
  let body = (await read('GET', `/users/${target}`)).json();
  assert.equal(body.isAdmin, true);
  assert.equal(body.isDelegatedAdmin, true);
  assert.equal((await make(false)).status, 204);
  body = (await read('GET', `/users/${target}`)).json();
  assert.equal(body.isAdmin, false);
  assert.equal(body.isDelegatedAdmin, true);
});

test('the fields mask returns and omits both flags', async (t) => {
  const { read, id } = await setup(t);
  const target = id(`delegate@${PRIMARY}`);
  const listed = await read('GET', '/users', {
    query: {
      customer: 'my_customer',
      maxResults: 500,
      fields: 'users(id,isAdmin,isDelegatedAdmin)',
    },
  });
  assert.equal(listed.status, 200, listed.text);
  const page = listed.json().users as Record<string, unknown>[];
  assert.equal(page.length, 4);
  for (const user of page) {
    assert.deepEqual(Object.keys(user).sort(), [
      'id',
      'isAdmin',
      'isDelegatedAdmin',
    ]);
  }
  const selected = (page as unknown as Flagged[]).find(
    (user) => user.id === target,
  )!;
  assert.equal(selected.isAdmin, false);
  assert.equal(selected.isDelegatedAdmin, true);

  const get = await read('GET', `/users/${target}`, {
    query: { fields: 'id,isAdmin,isDelegatedAdmin' },
  });
  assert.deepEqual(get.json(), {
    id: target,
    isAdmin: false,
    isDelegatedAdmin: true,
  });

  const omitted = await read('GET', '/users', {
    query: { customer: 'my_customer', maxResults: 500, fields: 'users(id)' },
  });
  for (const user of omitted.json().users as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(user), ['id']);
  }
  const omittedGet = await read('GET', `/users/${target}`, {
    query: { fields: 'id' },
  });
  assert.deepEqual(omittedGet.json(), { id: target });
});

test('a 0.5.0 domain file without the column opens and answers false', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'delegated-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await startHarness({ dataDir: dir });
  const { domain } = first.mock.domains.create(SPEC, NOW, {
    fixtures: {
      file: 'fixtures.json',
      data: parseFixtures(FIXTURES, 'fixtures.json'),
    },
  });
  const customerId = domain.customerId;
  const target = row<{ id: string }>(
    domain.db
      .prepare('SELECT id FROM users WHERE primary_email = ?')
      .get(`delegate@${PRIMARY}`),
  )!.id;
  first.mock.close();
  // A 0.5.0 file has no is_delegated_admin column. Drop the views first, because
  // SQLite refuses to drop a column that a view reads.
  const file = join(dir, 'domains', `${customerId}.sqlite`);
  const raw = new DatabaseSync(file);
  raw.exec('DROP VIEW IF EXISTS users_listed');
  raw.exec('DROP VIEW IF EXISTS deleted_users_listed');
  raw.exec('ALTER TABLE users DROP COLUMN is_delegated_admin');
  raw.exec('ALTER TABLE deleted_users DROP COLUMN is_delegated_admin');
  raw.close();

  const second = await startHarness({ dataDir: dir });
  t.after(() => second.close());
  const reopened = second.mock.domains.get(customerId)!;
  const api = directoryClient(
    second,
    grantToken(second, reopened, READ_SCOPES),
  );
  const one = await api('GET', `/users/${target}`);
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json().isDelegatedAdmin, false);
  const listed = await api('GET', '/users', {
    query: { customer: 'my_customer', maxResults: 500 },
  });
  for (const user of listed.json().users as Flagged[]) {
    assert.equal(user.isDelegatedAdmin, false, user.primaryEmail);
  }
});
