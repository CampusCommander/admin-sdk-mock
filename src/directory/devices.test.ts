import assert from 'node:assert/strict';
import test from 'node:test';
import { READ_SCOPES } from '../auth/scopes.ts';
import { fakeClock, type FakeClock } from '../clock.ts';
import { NO_OVERRIDES } from '../http/types.ts';
import { parseFixtures } from '../seed/fixtures.ts';
import { buildLayout } from '../seed/layout.ts';
import { CURRENT_MODELS, EXPIRED_MODELS } from '../seed/models.ts';
import { row, rows } from '../store/sqlite.ts';
import {
  grantToken,
  seedTestDomain,
  startHarness,
} from '../testing/harness.ts';

const SPEC = {
  tier: 'small',
  seed: 'devices',
  layout: 'role-first',
  counts: { schools: 2, students: 300, staff: 40, devices: 700 },
};
const LIST = '/admin/directory/v1/customer/my_customer/devices/chromeos';
const DAY_MS = 86_400_000;

interface Device {
  deviceId: string;
  serialNumber: string;
  lastSync: string;
  autoUpdateExpiration?: string;
  autoUpdateThrough?: string;
  osVersionCompliance?: string;
  recentUsers?: unknown[];
  activeTimeRanges?: unknown[];
}

type DeviceBody = Record<string, unknown> & { serialNumber: string };

/** A fixture time, `days` before the clock start, in the ISO form a fixture reads. */
const daysBefore = (clock: FakeClock, days: number) =>
  new Date(clock.now() - days * DAY_MS).toISOString();

/** The same instant as a `sync:` bound, which reads a whole UTC day. */
const syncBound = (clock: FakeClock, days: number) =>
  daysBefore(clock, days).slice(0, 10);

/** Seed an empty domain with hand-written fixture devices and grant a read token. */
async function fixtureSetup(
  t: import('node:test').TestContext,
  devices: (clock: FakeClock) => Record<string, unknown>[],
) {
  const clock = fakeClock();
  const harness = await startHarness({ clock });
  t.after(() => harness.close());
  const { domain } = harness.mock.domains.create(
    { tier: 'empty', seed: 'device-fixtures', name: 'Fixture District' },
    harness.mock.clock.now(),
    {
      fixtures: {
        file: 'inline.json',
        data: parseFixtures({ devices: devices(clock) }, 'inline.json'),
      },
    },
  );
  const token = grantToken(harness, domain, READ_SCOPES);
  const list = (query: Record<string, string | number> = {}) =>
    harness.request({ host: 'admin.googleapis.com', path: LIST, token, query });
  const get = (id: string) =>
    harness.request({
      host: 'admin.googleapis.com',
      path: `${LIST}/${id}`,
      token,
    });
  const devicesBySerial = async (
    query: Record<string, string | number> = {},
  ) => {
    const body = (await list(query)).json();
    return new Map<string, DeviceBody>(
      (body.chromeosdevices as DeviceBody[]).map((device) => [
        device.serialNumber,
        device,
      ]),
    );
  };
  const idOf = (serialNumber: string) =>
    row<{ device_id: string }>(
      domain.db
        .prepare('SELECT device_id FROM devices WHERE serial_number = ?')
        .get(serialNumber),
    )!.device_id;
  return { clock, harness, domain, token, list, get, devicesBySerial, idOf };
}

async function setup(t: import('node:test').TestContext) {
  const harness = await startHarness();
  t.after(() => harness.close());
  const domain = seedTestDomain(harness, SPEC);
  const token = grantToken(harness, domain, READ_SCOPES);
  const list = (query: Record<string, string | number> = {}) =>
    harness.request({ host: 'admin.googleapis.com', path: LIST, token, query });
  const all = async (query: Record<string, string | number> = {}) => {
    const devices: Device[] = [];
    let pageToken: string | undefined;
    do {
      const response = await list({
        ...query,
        ...(pageToken ? { pageToken } : {}),
      });
      assert.equal(response.status, 200, response.text);
      const body = response.json();
      devices.push(...(body.chromeosdevices ?? []));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return devices;
  };
  const count = (where: string) =>
    Number(
      row<{ n: number }>(
        domain.db
          .prepare(`SELECT count(*) AS n FROM devices WHERE ${where}`)
          .get(),
      )?.n,
    );
  return { harness, domain, token, list, all, count };
}

test('paging returns every device exactly once', async (t) => {
  const { all, list } = await setup(t);
  const devices = await all();
  assert.equal(devices.length, 700);
  assert.equal(new Set(devices.map((device) => device.deviceId)).size, 700);
  assert.equal((await list()).json().chromeosdevices.length, 100);
});

test('maxResults clamps at 300 and rejects values below 1', async (t) => {
  const { list } = await setup(t);
  assert.equal(
    (await list({ maxResults: 300 })).json().chromeosdevices.length,
    300,
  );
  assert.equal(
    (await list({ maxResults: 301 })).json().chromeosdevices.length,
    300,
  );
  assert.equal((await list({ maxResults: 0 })).status, 400);
  assert.equal((await list({ maxResults: 'abc' })).status, 400);
});

test('ordering holds across pages in both directions', async (t) => {
  const { all } = await setup(t);
  const ascending = await all({ orderBy: 'SERIAL_NUMBER', maxResults: 250 });
  const serials = ascending.map((device) => device.serialNumber);
  assert.deepEqual(serials, [...serials].sort());
  const descending = await all({
    orderBy: 'lastSync',
    sortOrder: 'DESCENDING',
    maxResults: 250,
  });
  assert.equal(descending.length, 700);
  for (let i = 1; i < descending.length; i++)
    assert.ok(descending[i - 1].lastSync >= descending[i].lastSync);
});

test('orgUnitPath selects one OU or its subtree', async (t) => {
  const { all, count, domain, list } = await setup(t);
  const school = buildLayout(domain.spec).schools[0];
  const container = school.deviceOus.cart.split('/').slice(0, -1).join('/');
  assert.equal((await all({ orgUnitPath: container.slice(1) })).length, 0);
  const subtree = await all({
    orgUnitPath: container.slice(1),
    includeChildOrgunits: 'true',
  });
  assert.equal(subtree.length, count(`org_unit_path LIKE '${container}/%'`));
  assert.ok(subtree.length > 0);
  assert.equal((await list({ includeChildOrgunits: 'true' })).status, 400);
});

test('query operators match the stored data', async (t) => {
  const { all, count, domain, list } = await setup(t);
  assert.equal(
    (await all({ query: 'status:disabled' })).length,
    count("status = 'DISABLED'"),
  );
  const sample = row<{
    serial_number: string;
    device_id: string;
    annotated_asset_id: string;
  }>(
    domain.db
      .prepare(
        'SELECT serial_number, device_id, annotated_asset_id FROM devices WHERE annotated_asset_id IS NOT NULL LIMIT 1',
      )
      .get(),
  )!;
  const bySerial = await all({
    query: `id:${sample.serial_number.slice(0, 5)}`,
  });
  assert.ok(bySerial.some((device) => device.deviceId === sample.device_id));
  const byText = await all({ query: sample.annotated_asset_id });
  assert.ok(byText.some((device) => device.deviceId === sample.device_id));
  const since = new Date(domain.record.seededAt - 3 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  assert.equal(
    (await all({ query: `sync:${since}..` })).length,
    count(`last_sync >= ${Date.parse(`${since}T00:00:00Z`)}`),
  );
  assert.equal((await list({ query: 'robots:1' })).status, 400);
});

test('projection BASIC drops the report arrays', async (t) => {
  const { list } = await setup(t);
  const full = (
    await list({ query: 'status:provisioned', maxResults: 50 })
  ).json().chromeosdevices as Device[];
  assert.ok(full.some((device) => device.activeTimeRanges));
  assert.ok(full.some((device) => device.recentUsers));
  const basic = (
    await list({
      query: 'status:provisioned',
      maxResults: 50,
      projection: 'BASIC',
    })
  ).json().chromeosdevices as Device[];
  assert.ok(
    basic.every((device) => !device.activeTimeRanges && !device.recentUsers),
  );
});

test('get returns one device or the Google not-found error', async (t) => {
  const { harness, token, domain } = await setup(t);
  const id = rows<{ device_id: string }>(
    domain.db.prepare('SELECT device_id FROM devices LIMIT 1').all(),
  )[0].device_id;
  const found = await harness.request({
    host: 'admin.googleapis.com',
    path: `${LIST}/${id}`,
    token,
  });
  assert.equal(found.json().deviceId, id);
  const missing = await harness.request({
    host: 'admin.googleapis.com',
    path: `${LIST}/nope`,
    token,
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json().error.message, 'Resource Not Found: deviceId');
});

test('hidden devices disappear from lists and gets', async (t) => {
  const { harness, token, domain, all } = await setup(t);
  const id = rows<{ device_id: string }>(
    domain.db.prepare('SELECT device_id FROM devices LIMIT 1').all(),
  )[0].device_id;
  harness.mock.overrides = { ...NO_OVERRIDES, hidden: () => new Set([id]) };
  const devices = await all();
  assert.equal(devices.length, 699);
  const response = await harness.request({
    host: 'admin.googleapis.com',
    path: `${LIST}/${id}`,
    token,
  });
  assert.equal(response.status, 404);
});

test('a page token fails for another query and after a reset', async (t) => {
  const { harness, domain, list } = await setup(t);
  const token = (await list({ query: 'status:provisioned' })).json()
    .nextPageToken as string;
  assert.equal(
    (await list({ query: 'status:disabled', pageToken: token })).status,
    400,
  );
  harness.mock.domains.reset(domain.customerId, domain.record.seededAt + 1);
  assert.equal(
    (await list({ query: 'status:provisioned', pageToken: token })).status,
    400,
  );
});

test('fields trims each device', async (t) => {
  const { list } = await setup(t);
  const body = (
    await list({
      fields: 'chromeosdevices(deviceId,serialNumber),nextPageToken',
    })
  ).json();
  assert.deepEqual(Object.keys(body).sort(), [
    'chromeosdevices',
    'nextPageToken',
  ]);
  assert.deepEqual(Object.keys(body.chromeosdevices[0]).sort(), [
    'deviceId',
    'serialNumber',
  ]);
});

function forge(token: string, cursor: unknown): string {
  const { f } = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  return Buffer.from(JSON.stringify({ f, c: cursor })).toString('base64url');
}

test('a forged page token with a short cursor answers 400, not 500', async (t) => {
  const { list } = await setup(t);
  const first = await list({ maxResults: 5 });
  const token = first.json().nextPageToken;
  assert.equal((await list({ maxResults: 5, pageToken: token })).status, 200);
  for (const cursor of [[], ['x'], ['x', 'y', 'z']]) {
    const response = await list({
      maxResults: 5,
      pageToken: forge(token, cursor),
    });
    assert.equal(response.status, 400, response.text);
  }
});

test('a device without a support date answers neither update field', async (t) => {
  const { devicesBySerial, get, idOf } = await fixtureSetup(t, () => [
    {
      serialNumber: 'SN-UNDATED',
      model: CURRENT_MODELS[0].name,
      autoUpdateThrough: null,
    },
    { serialNumber: 'SN-DATED', model: CURRENT_MODELS[0].name },
  ]);
  const listed = await devicesBySerial();
  const undated = listed.get('SN-UNDATED')!;
  assert.equal(Object.hasOwn(undated, 'autoUpdateExpiration'), false);
  assert.equal(Object.hasOwn(undated, 'autoUpdateThrough'), false);
  const dated = listed.get('SN-DATED')!;
  assert.equal(typeof dated.autoUpdateExpiration, 'string');
  assert.match(String(dated.autoUpdateThrough), /^\d{4}-\d{2}-\d{2}$/);
  const got = (await get(idOf('SN-UNDATED'))).json() as DeviceBody;
  assert.equal(Object.hasOwn(got, 'autoUpdateExpiration'), false);
  assert.equal(Object.hasOwn(got, 'autoUpdateThrough'), false);
});

test('a device without a support date follows its OS version compliance', async (t) => {
  const expired = EXPIRED_MODELS[0].name;
  const current = CURRENT_MODELS[0].name;
  const { devicesBySerial } = await fixtureSetup(t, () => [
    {
      serialNumber: 'SN-EXPIRED-UNDATED',
      model: expired,
      autoUpdateThrough: null,
    },
    {
      serialNumber: 'SN-CURRENT-UNDATED',
      model: current,
      autoUpdateThrough: null,
    },
    { serialNumber: 'SN-EXPIRED-DATED', model: expired },
    { serialNumber: 'SN-CURRENT-DATED', model: current },
  ]);
  const listed = await devicesBySerial();
  assert.equal(
    listed.get('SN-EXPIRED-UNDATED')!.osVersionCompliance,
    'notCompliant',
  );
  assert.equal(
    listed.get('SN-CURRENT-UNDATED')!.osVersionCompliance,
    'compliant',
  );
  assert.equal(
    listed.get('SN-EXPIRED-DATED')!.osVersionCompliance,
    'notCompliant',
  );
  assert.equal(
    listed.get('SN-CURRENT-DATED')!.osVersionCompliance,
    'compliant',
  );
});

test('a device that never synced answers no lastSync and no telemetry report', async (t) => {
  const { devicesBySerial, get, harness, token, idOf, domain, clock } =
    await fixtureSetup(t, (fixtureClock) => [
      { serialNumber: 'SN-NEVER', lastSync: null },
      { serialNumber: 'SN-SYNCED', lastSync: daysBefore(fixtureClock, 8) },
    ]);
  const listed = await devicesBySerial();
  const never = listed.get('SN-NEVER')!;
  assert.equal(Object.hasOwn(never, 'lastSync'), false);
  assert.equal(Object.hasOwn(never, 'activeTimeRanges'), false);
  assert.equal(Object.hasOwn(never, 'recentUsers'), false);
  const synced = listed.get('SN-SYNCED')!;
  assert.equal(synced.lastSync, daysBefore(clock, 8));
  assert.ok(Array.isArray(synced.activeTimeRanges));
  const got = (await get(idOf('SN-NEVER'))).json() as DeviceBody;
  assert.equal(Object.hasOwn(got, 'lastSync'), false);
  const id = idOf('SN-NEVER');
  const telemetry = await harness.request({
    host: 'chromemanagement.googleapis.com',
    path: `/v1/customers/my_customer/telemetry/devices/${id}`,
    token,
    query: { readMask: 'name,batteryInfo,batteryStatusReport' },
  });
  assert.equal(telemetry.status, 200, telemetry.text);
  const report = telemetry.json() as Record<string, unknown>;
  assert.equal(
    report.name,
    `customers/${domain.customerId}/telemetry/devices/${id}`,
  );
  assert.equal(Object.hasOwn(report, 'batteryInfo'), false);
  assert.equal(Object.hasOwn(report, 'batteryStatusReport'), false);
});

test('a last-sync filter keeps its answers for devices with a time', async (t) => {
  const { devicesBySerial, clock } = await fixtureSetup(t, (fixtureClock) => [
    { serialNumber: 'SN-NEVER', lastSync: null },
    { serialNumber: 'SN-OLD', lastSync: daysBefore(fixtureClock, 281) },
    { serialNumber: 'SN-NEW', lastSync: daysBefore(fixtureClock, 130) },
  ]);
  const after = await devicesBySerial({
    query: `sync:${syncBound(clock, 161)}..`,
  });
  assert.deepEqual([...after.keys()], ['SN-NEW']);
  const before = await devicesBySerial({
    query: `sync:..${syncBound(clock, 250)}`,
  });
  assert.deepEqual([...before.keys()], ['SN-OLD']);
  const all = await devicesBySerial();
  assert.equal(all.size, 3);
  const sorted = await devicesBySerial({ orderBy: 'lastSync' });
  assert.deepEqual([...sorted.keys()], ['SN-NEVER', 'SN-OLD', 'SN-NEW']);
});
