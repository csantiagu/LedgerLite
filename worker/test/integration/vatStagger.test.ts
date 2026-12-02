// Changing the VAT stagger (which months quarters end in). Quarters locked on the old dates must be
// unlocked first, so no lock ends mid-quarter; afterwards quarters and their figures follow the new dates.
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import app from '../../src/index';
import { issueAccessToken } from '../../src/middleware/auth';

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const uid = () => crypto.randomUUID().replace(/-/g, '');
let ownerToken = '';
let ownerId = '';

type Json = any;   // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await app.fetch(new Request(`http://api.test${path}`, {
    method,
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

beforeAll(async () => {
  ownerId = uid();
  await env.DB.prepare(`INSERT INTO users (id, email, name, role, password_hash) VALUES (?, ?, 'Olivia', 'owner', 'x')`)
    .bind(ownerId, `${ownerId}@test.local`).run();
  ownerToken = await issueAccessToken(ownerId, `${ownerId}@test.local`, 'owner', env.JWT_SECRET);
  await env.DB.prepare('UPDATE company_settings SET vat_quarter_end_month = 3 WHERE id = 1').run();
});

describe('changing the VAT stagger', () => {
  it('refuses while a quarter is locked on the old dates, then follows the new dates once unlocked', async () => {
    expect((await call('POST', '/api/v1/periods/lock', { periodEnd: '2018-09-30' })).status).toBe(201);

    const refused = await call('PATCH', '/api/v1/settings/company', { vat_quarter_end_month: 2 });
    expect(refused.status).toBe(409);
    expect(refused.body.lockedOnOldStagger).toEqual(['2018-09-30']);
    expect(refused.body.error).toContain('30/09/2018');

    // Saving other settings with the same stagger still works
    expect((await call('PATCH', '/api/v1/settings/company', { vat_quarter_end_month: 3, phone: '0100' })).status).toBe(200);

    expect((await call('POST', '/api/v1/periods/unlock', { reason: 'Wrong VAT stagger' })).status).toBe(200);
    expect((await call('PATCH', '/api/v1/settings/company', { vat_quarter_end_month: 2 })).status).toBe(200);

    const periods = (await call('GET', '/api/v1/periods')).body;
    expect(periods.quarterEndMonth).toBe(2);
    expect(periods.quarters.length).toBeGreaterThan(4);
    for (const q of periods.quarters as Json[]) {
      expect(['02', '05', '08', '11']).toContain(q.end.slice(5, 7));
      expect(['12', '03', '06', '09']).toContain(q.start.slice(5, 7));
    }

    // Locks now go on the new quarter ends
    expect((await call('POST', '/api/v1/periods/lock', { periodEnd: '2018-09-30' })).status).toBe(400);
    expect((await call('POST', '/api/v1/periods/lock', { periodEnd: '2018-11-30' })).status).toBe(201);
    // A quarter locked on the new dates doesn't block saving the same stagger
    expect((await call('PATCH', '/api/v1/settings/company', { vat_quarter_end_month: 2 })).status).toBe(200);
  });

  it('flags locks left on other quarter dates, and locking the quarter they fall in keeps its figures', async () => {
    // As if the stagger was changed before the guard existed: 30/11/2018 is mid-quarter on Jan/Apr/Jul/Oct
    await env.DB.prepare('UPDATE company_settings SET vat_quarter_end_month = 1 WHERE id = 1').run();
    let periods = (await call('GET', '/api/v1/periods')).body;
    expect(periods.misalignedLocks).toEqual(['2018-11-30']);

    // Locking Nov 2018–Jan 2019 snapshots that whole quarter (it used to be skipped)
    const locked = await call('POST', '/api/v1/periods/lock', { periodEnd: '2019-01-31' });
    expect(locked.status).toBe(201);
    const { results } = await env.DB.prepare('SELECT period_start, period_end FROM period_snapshots WHERE period_lock_id = ?')
      .bind(locked.body.id).all<{ period_start: string; period_end: string }>();
    expect(results).toEqual([{ period_start: '2018-11-01', period_end: '2019-01-31' }]);

    // Unlocking newest first clears the warning
    expect((await call('POST', '/api/v1/periods/unlock', { reason: 'Relock on HMRC dates' })).status).toBe(200);
    expect((await call('POST', '/api/v1/periods/unlock', { reason: 'Relock on HMRC dates' })).status).toBe(200);
    periods = (await call('GET', '/api/v1/periods')).body;
    expect(periods.misalignedLocks).toEqual([]);
    expect(periods.lockDate).toBeNull();
  });
});
