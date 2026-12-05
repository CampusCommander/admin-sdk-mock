import { createRandom, type Random } from '../random.ts';
import { row, rows } from '../store/sqlite.ts';
import type { SeedContext } from './context.ts';

interface StaffRow {
  id: string;
  suspended: number;
}

/** Draw `count` entries without replacement, in a deterministic order. */
function sample<T>(random: Random, items: readonly T[], count: number): T[] {
  const pool = [...items];
  const picked: T[] = [];
  const take = Math.min(Math.max(count, 0), pool.length);
  for (let index = 0; index < take; index++) {
    picked.push(...pool.splice(random.int(0, pool.length - 1), 1));
  }
  return picked;
}

/**
 * Draw the admin flags of a seeded tier. It runs after every other seed step and
 * changes flag values only: no row count, no `role`, and no `suspended` value.
 * The draw uses its own streams, so the earlier seeds keep their bytes.
 */
export function seedAdmins(ctx: SeedContext, customSchemas: boolean): void {
  const { spec, db } = ctx;
  const staff = rows<StaffRow>(
    db
      .prepare(
        "SELECT id, suspended FROM users WHERE role = 'staff' ORDER BY ord",
      )
      .all(),
  );
  if (staff.length === 0) return;
  const random = createRandom(`admins/${spec.seed}`);
  const activeStaff = staff.filter((person) => person.suspended === 0);
  const suspendedStaff = staff.filter((person) => person.suspended === 1);
  const superAdmins = sample(random, activeStaff, spec.rates.superAdmins);
  const users = Number(
    row<{ n: number }>(db.prepare('SELECT count(*) AS n FROM users').get())?.n,
  );
  const wanted = Math.round(users * spec.rates.delegatedAdmins);
  const delegatedCount = Math.min(
    staff.length,
    spec.rates.delegatedAdmins > 0 ? Math.max(1, wanted) : wanted,
  );
  const delegated: StaffRow[] = [];
  const chosen = new Set<string>();
  const take = (person: StaffRow | undefined) => {
    if (!person || chosen.has(person.id) || delegated.length >= delegatedCount)
      return;
    chosen.add(person.id);
    delegated.push(person);
  };
  // Scope 4, as ruled: a suspended staff user takes the first delegated slot
  // when the staff holds one, the first drawn active super admin takes the
  // next, and the remaining slots come from the staff that is left, active or
  // suspended. At a quota of 1 with suspended staff the one delegated admin is
  // therefore suspended and no user holds both flags; from a quota of 2 both
  // rules hold.
  if (delegatedCount > 0 && suspendedStaff.length > 0)
    take(sample(random, suspendedStaff, 1)[0]);
  take(superAdmins[0]);
  const rest = staff.filter((person) => !chosen.has(person.id));
  for (const person of sample(random, rest, delegatedCount - delegated.length))
    take(person);

  const setAdmin = db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?');
  const setDelegated = db.prepare(
    'UPDATE users SET is_delegated_admin = 1 WHERE id = ?',
  );
  for (const person of superAdmins) setAdmin.run(person.id);
  for (const person of delegated) setDelegated.run(person.id);

  // Without the opt-in scenario no user holds a two-step value, as in 0.5.0.
  if (!customSchemas) return;
  const admins = rows<StaffRow>(
    db
      .prepare(
        'SELECT id, suspended FROM users WHERE is_admin = 1 OR is_delegated_admin = 1 ORDER BY ord',
      )
      .all(),
  );
  const twoStep = createRandom(`admins-2sv/${spec.seed}`);
  const active = admins.filter((person) => person.suspended === 0);
  const suspended = admins.filter((person) => person.suspended === 1);
  const share = spec.rates.adminsWithout2Sv;
  const without =
    share > 0
      ? Math.min(active.length, Math.max(1, Math.round(active.length * share)))
      : 0;
  const withoutTwoStep = new Set(
    sample(twoStep, active, without).map((person) => person.id),
  );
  const update = db.prepare(
    'UPDATE user_profile_extra SET enrolled_in_2sv = ? WHERE user_id = ?',
  );
  for (const person of active)
    update.run(withoutTwoStep.has(person.id) ? 0 : 1, person.id);
  for (const person of suspended)
    update.run(twoStep.chance(share) ? 0 : 1, person.id);
}
