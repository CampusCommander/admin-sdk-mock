import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { READ_SCOPES } from '../auth/scopes.ts';
import { openDomainDb } from '../store/domain-db.ts';
import { rows } from '../store/sqlite.ts';
import {
  directoryClient,
  grantToken,
  seedTestDomain,
  startHarness,
} from '../testing/harness.ts';
import { seedDomain } from './seed.ts';
import { resolveSpec, SpecError } from './spec.ts';

const SEEDED_AT = Date.UTC(2026, 9, 9, 12);
const REVIEW = 'campus-commander-review';

function seeded(input: Record<string, unknown>, custom = true) {
  const db = openDomainDb(':memory:');
  const spec = resolveSpec(input);
  seedDomain(db, spec, SEEDED_AT, { customSchemas: custom });
  return { db, spec };
}

interface AdminRow {
  id: string;
  role: string;
  is_admin: number;
  is_delegated_admin: number;
  suspended: number;
  enrolled: number | null;
}

/** Every user with its admin flags, and its two-step value when the scenario ran. */
function adminRows(db: DatabaseSync): AdminRow[] {
  return rows<AdminRow>(
    db
      .prepare(
        'SELECT u.id, u.role, u.is_admin, u.is_delegated_admin, u.suspended, e.enrolled_in_2sv AS enrolled FROM users u LEFT JOIN user_profile_extra e ON e.user_id = u.id ORDER BY u.ord',
      )
      .all(),
  );
}

const isAdmin = (user: AdminRow) =>
  user.is_admin === 1 || user.is_delegated_admin === 1;

test('the review seed keeps the 0.5.0 counts and draws the admin flags', () => {
  const cases = [
    ['small', 563, 22],
    ['medium', 6703, 251],
  ] as const;
  for (const [tier, users, suspended] of cases) {
    const { db } = seeded({ tier, seed: REVIEW, customSchemas: true });
    const all = adminRows(db);
    assert.equal(all.length, users, tier);
    assert.equal(
      all.filter((user) => user.suspended === 1).length,
      suspended,
      tier,
    );
    const superAdmins = all.filter((user) => user.is_admin === 1);
    const delegated = all.filter((user) => user.is_delegated_admin === 1);
    assert.ok(superAdmins.length >= 3, tier);
    assert.equal(
      delegated.length,
      Math.round(users * 0.0075),
      `${tier} delegated`,
    );
    assert.ok(
      all.some((user) => user.is_admin === 1 && user.is_delegated_admin === 1),
      `${tier} both flags`,
    );
    const admins = all.filter(isAdmin);
    assert.ok(
      admins.some((user) => user.suspended === 1),
      `${tier} suspended admin`,
    );
    const active = admins.filter((user) => user.suspended === 0);
    const without = active.filter((user) => user.enrolled === 0);
    const withTwoStep = active.filter((user) => user.enrolled === 1);
    assert.equal(
      without.length,
      Math.round(active.length * 0.1),
      `${tier} active admins without two-step`,
    );
    assert.ok(without.length >= 1, `${tier} one without`);
    assert.ok(withTwoStep.length >= 1, `${tier} one with`);
  }
});

test('a delegated quota of one with suspended staff draws a suspended admin', () => {
  const { db } = seeded({
    tier: 'small',
    seed: REVIEW,
    customSchemas: true,
    rates: { delegatedAdmins: 0.001 },
  });
  const all = adminRows(db);
  assert.equal(all.length, 563);
  assert.ok(
    all.some((user) => user.role === 'staff' && user.suspended === 1),
    'the staff holds a suspended user',
  );
  const delegated = all.filter((user) => user.is_delegated_admin === 1);
  assert.equal(delegated.length, Math.round(563 * 0.001));
  assert.equal(
    delegated[0].suspended,
    1,
    'the one delegated admin is suspended',
  );
  assert.equal(
    all.filter((user) => user.is_admin === 1 && user.is_delegated_admin === 1)
      .length,
    0,
    'no user holds both flags',
  );
});

test('the same seed gives the same admin flags on a second start', () => {
  const input = { tier: 'small', seed: REVIEW, customSchemas: true };
  const first = adminRows(seeded(input).db);
  const second = adminRows(seeded(input).db);
  assert.deepEqual(first, second);
});

test('the draw changes no row, role, or suspended value, and no non-admin two-step value', () => {
  const drawn = adminRows(
    seeded({ tier: 'small', seed: REVIEW, customSchemas: true }).db,
  );
  const plain = adminRows(
    seeded({
      tier: 'small',
      seed: REVIEW,
      customSchemas: true,
      rates: { superAdmins: 0, delegatedAdmins: 0 },
    }).db,
  );
  assert.equal(drawn.length, plain.length);
  assert.equal(
    plain.filter((user) => user.is_admin === 1).length,
    3,
    'the three built-in admins',
  );
  assert.equal(plain.filter((user) => user.is_delegated_admin === 1).length, 0);
  assert.ok(drawn.filter(isAdmin).length > plain.filter(isAdmin).length);
  for (const [index, user] of drawn.entries()) {
    const other = plain[index];
    assert.equal(user.id, other.id);
    assert.equal(user.role, other.role);
    assert.equal(user.suspended, other.suspended);
    if (!isAdmin(user) && !isAdmin(other))
      assert.equal(user.enrolled, other.enrolled, user.id);
  }
});

test('a super admin count caps at the active staff, and zero draws none', () => {
  const input = {
    tier: 'small',
    seed: 'cap',
    counts: { schools: 1, students: 5, staff: 4, devices: 1 },
  } as const;
  const { db } = seeded({ ...input, rates: { superAdmins: 20 } });
  const all = adminRows(db);
  const activeStaff = all.filter(
    (user) => user.role === 'staff' && user.suspended === 0,
  ).length;
  assert.equal(
    all.filter((user) => user.is_admin === 1).length,
    3 + activeStaff,
  );
  const zero = adminRows(seeded({ ...input, rates: { superAdmins: 0 } }).db);
  assert.equal(zero.filter((user) => user.is_admin === 1).length, 3);
  assert.equal(
    zero.filter((user) => user.is_delegated_admin === 1).length,
    Math.round(all.length * 0.0075) || 1,
  );
});

test('without the opt-in scenario no user holds a two-step value', async (t) => {
  const harness = await startHarness();
  t.after(() => harness.close());
  const domain = seedTestDomain(harness, {
    tier: 'small',
    seed: 'no-custom',
    counts: { schools: 1, students: 5, staff: 4, devices: 1 },
  });
  const table = domain.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_profile_extra'",
    )
    .get();
  assert.equal(table, undefined);
  const users = rows<{ is_admin: number; is_delegated_admin: number }>(
    domain.db.prepare('SELECT is_admin, is_delegated_admin FROM users').all(),
  );
  assert.ok(users.filter((user) => user.is_admin === 1).length > 3);
  const api = directoryClient(
    harness,
    grantToken(harness, domain, READ_SCOPES),
  );
  const listed = await api('GET', '/users', {
    query: { customer: 'my_customer', maxResults: 500 },
  });
  assert.equal(listed.status, 200, listed.text);
  for (const user of listed.json().users as { isEnrolledIn2Sv: boolean }[])
    assert.equal(user.isEnrolledIn2Sv, false);
});

test('the empty tier keeps its one super admin', () => {
  const { db } = seeded({ tier: 'empty', seed: 'empty-admins' }, false);
  const users = rows<{ is_admin: number; is_delegated_admin: number }>(
    db.prepare('SELECT is_admin, is_delegated_admin FROM users').all(),
  );
  assert.equal(users.length, 1);
  assert.equal(users[0].is_admin, 1);
  assert.equal(users[0].is_delegated_admin, 0);
});

test('the admin rates validate', () => {
  const bad = [
    { superAdmins: 2.5 },
    { superAdmins: 21 },
    { delegatedAdmins: 0.06 },
    { adminsWithout2Sv: 1.5 },
  ];
  for (const rates of bad)
    assert.throws(
      () => resolveSpec({ tier: 'small', seed: 'rates-bad', rates }),
      SpecError,
      JSON.stringify(rates),
    );
  assert.throws(
    () => resolveSpec({ tier: 'empty', seed: 'rates-empty', rates: {} }),
    SpecError,
  );
  const good = resolveSpec({
    tier: 'small',
    seed: 'rates-good',
    rates: { superAdmins: 20, delegatedAdmins: 0.05, adminsWithout2Sv: 0 },
  });
  assert.deepEqual(
    [
      good.rates.superAdmins,
      good.rates.delegatedAdmins,
      good.rates.adminsWithout2Sv,
    ],
    [20, 0.05, 0],
  );
  const defaults = resolveSpec({ tier: 'small', seed: 'rates-default' }).rates;
  assert.deepEqual(
    [defaults.superAdmins, defaults.delegatedAdmins, defaults.adminsWithout2Sv],
    [2, 0.0075, 0.1],
  );
});
