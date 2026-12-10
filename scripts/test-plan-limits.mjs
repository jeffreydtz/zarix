// Isolated PostgreSQL: grandfathered Premium, new Free 3/20, recurring gate.
import assert from 'node:assert/strict';
import { bootDatabase, seedDatabase, asRole, ids, digest } from './lib/test-isolated-database.mjs';

const { db } = await bootDatabase({ legacyGrants: true });
const results = [];
const test = async (name, fn) => {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
  } catch (error) {
    results.push({ name, status: 'FAIL', error: error.message });
  }
};
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);
const messageOf = (error) => String(error?.message || error);
const rejectsPlan = async (fn, key) => {
  await assert.rejects(fn, (error) => messageOf(error).includes(key));
};
const accountPayload = (name) => JSON.stringify({ name, type: 'bank', currency: 'ARS' });
const createAccount = (userId, key, name) => asRole(db, 'service_role', null, async (tx) =>
  (await tx.query(
    'SELECT public.create_account_with_opening_balance($1,$2,$3,$4::jsonb,0) AS account',
    [userId, key, digest(key), accountPayload(name)]
  )).rows[0].account
);
const freeId = '33333333-3333-4333-8333-333333333333';

try {
  await seedDatabase(db);
  await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [freeId, 'test-free@zarix.invalid']);

  await test('handle_new_user inserts new profiles as Free (CANCELED, no paid period)', async () => {
    const row = (await db.query(
      'SELECT status::text AS status, current_period_end, grace_period_end FROM users WHERE id=$1',
      [freeId]
    )).rows[0];
    assert.equal(row.status, 'CANCELED');
    assert.equal(row.current_period_end, null);
    assert.equal(row.grace_period_end, null);
    assert.equal(await count('SELECT public.plan_account_limit($1) AS n', [freeId]), 3);
    assert.equal(await count('SELECT public.user_is_premium($1)::int AS n', [freeId]), 0);
  });

  await test('existing ACTIVE fixtures stay Premium (grandfathering)', async () => {
    const row = (await db.query('SELECT status::text AS status FROM users WHERE id=$1', [ids.a])).rows[0];
    assert.equal(row.status, 'ACTIVE');
    assert.equal(await count('SELECT public.user_is_premium($1)::int AS n', [ids.a]), 1);
    assert.equal(await count('SELECT public.plan_account_limit($1) AS n', [ids.a]), 20);
    const before = await count('SELECT count(*) AS n FROM accounts WHERE user_id=$1 AND is_active', [ids.a]);
    assert.ok(before >= 2);
    const created = await createAccount(ids.a, 'grandfather-account-001', 'Cuenta extra Premium');
    assert.equal(created.user_id, ids.a);
    assert.equal(
      await count('SELECT count(*) AS n FROM accounts WHERE user_id=$1 AND is_active', [ids.a]),
      before + 1
    );
  });

  await test('new Free user can create 3 active accounts and is rejected on the 4th', async () => {
    for (let n = 1; n <= 3; n += 1) {
      const created = await createAccount(freeId, `free-account-00${n}`, `Free ${n}`);
      assert.equal(created.user_id, freeId);
    }
    assert.equal(await count('SELECT count(*) AS n FROM accounts WHERE user_id=$1 AND is_active', [freeId]), 3);
    await rejectsPlan(
      () => createAccount(freeId, 'free-account-004', 'Free 4'),
      'plan_account_limit'
    );
    assert.equal(await count('SELECT count(*) AS n FROM accounts WHERE user_id=$1 AND is_active', [freeId]), 3);
  });

  await test('Free cannot reactivate a 4th archived account', async () => {
    const third = (await db.query(
      "SELECT id FROM accounts WHERE user_id=$1 AND name='Free 3'",
      [freeId]
    )).rows[0].id;
    await db.query('UPDATE accounts SET is_active=false WHERE id=$1 AND user_id=$2', [third, freeId]);
    await createAccount(freeId, 'free-account-005', 'Free 5');
    await rejectsPlan(
      () => db.query('UPDATE accounts SET is_active=true WHERE id=$1 AND user_id=$2', [third, freeId]),
      'plan_account_limit'
    );
    assert.equal(await count('SELECT count(*) AS n FROM accounts WHERE user_id=$1 AND is_active', [freeId]), 3);
  });

  await test('Free recurring create is rejected; existing Premium rules stay writable', async () => {
    const freeAccount = (await db.query(
      'SELECT id FROM accounts WHERE user_id=$1 AND is_active LIMIT 1',
      [freeId]
    )).rows[0].id;
    await rejectsPlan(
      () => db.query(
        `INSERT INTO recurring_rules(user_id,account_id,type,amount,currency,description,frequency,start_date)
         VALUES($1,$2,'expense',100,'ARS','Alquiler Free','monthly','2026-11-01')`,
        [freeId, freeAccount]
      ),
      'plan_premium_required'
    );
    const premiumAccount = (await db.query(
      'SELECT id FROM accounts WHERE user_id=$1 AND is_active LIMIT 1',
      [ids.a]
    )).rows[0].id;
    const inserted = await db.query(
      `INSERT INTO recurring_rules(user_id,account_id,type,amount,currency,description,frequency,start_date)
       VALUES($1,$2,'expense',400,'ARS','Alquiler Premium','monthly','2026-11-01') RETURNING id`,
      [ids.a, premiumAccount]
    );
    assert.equal(inserted.rows.length, 1);
    await rejectsPlan(
      () => db.query(
        `INSERT INTO investments(user_id,account_id,type,name,quantity,purchase_price,purchase_currency,purchase_date)
         VALUES($1,$2,'stock_us','Free stock',1,10,'USD','2026-11-01')`,
        [freeId, freeAccount]
      ),
      'plan_premium_required'
    );
  });

  await test('table default for new user rows is CANCELED and existing ACTIVE rows were not rewritten', async () => {
    const def = (await db.query(`
      SELECT column_default FROM information_schema.columns
      WHERE table_schema='public' AND table_name='users' AND column_name='status'
    `)).rows[0].column_default;
    assert.match(String(def), /CANCELED/);
    assert.equal(
      (await db.query("SELECT status::text AS status FROM users WHERE id=$1", [ids.a])).rows[0].status,
      'ACTIVE'
    );
  });

  const scholarId = '44444444-4444-4444-8444-444444444444';
  const paidIds = [
    '55555555-5555-4555-8555-555555555551',
    '55555555-5555-4555-8555-555555555552',
    '55555555-5555-4555-8555-555555555553',
    '55555555-5555-4555-8555-555555555554',
    '55555555-5555-4555-8555-555555555555',
    '55555555-5555-4555-8555-555555555556',
    '55555555-5555-4555-8555-555555555557',
    '55555555-5555-4555-8555-555555555558',
  ];
  await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [scholarId, 'test-scholar@zarix.invalid']);
  for (let i = 0; i < paidIds.length; i += 1) {
    await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [paidIds[i], `test-paid-${i}@zarix.invalid`]);
  }

  const grantAs = (role, userId, target, source = 'organizacion') => asRole(db, role, userId, async (tx) =>
    (await tx.query(
      'SELECT public.grant_premium_scholarship($1,$2,$3,NULL) AS grant',
      [target, source, 'beca de prueba']
    )).rows[0].grant
  );
  const markPaid = async (id, n) => {
    await db.query(
      "UPDATE users SET status='ACTIVE', mp_preapproval_id=$2 WHERE id=$1",
      [id, `preapproval-paid-${n}`]
    );
  };

  await test('grandfathered ACTIVE without Mercado Pago does not create scholarship quota', async () => {
    assert.equal(await count('SELECT public.paid_premium_count() AS n'), 0);
    assert.equal(await count('SELECT public.active_premium_scholarship_count() AS n'), 0);
    await rejectsPlan(() => grantAs('service_role', null, scholarId), 'premium_scholarship_quota');
  });

  await test('authenticated clients cannot insert grants or call the admin RPC', async () => {
    await assert.rejects(
      () => asRole(db, 'authenticated', scholarId, (tx) => tx.query(
        `INSERT INTO premium_grants(user_id,starts_at,ends_at,source,reason)
         VALUES ($1,now(),now()+interval '12 months','organizacion','no')`,
        [scholarId]
      )),
      (error) => /permission denied|premium_scholarship_forbidden/i.test(messageOf(error))
    );
    await assert.rejects(
      () => grantAs('authenticated', scholarId, scholarId),
      (error) => /permission denied|premium_scholarship_forbidden/i.test(messageOf(error))
    );
  });

  await test('four paid Premium seats open one 12-month scholarship', async () => {
    for (let i = 0; i < 4; i += 1) await markPaid(paidIds[i], i + 1);
    assert.equal(await count('SELECT public.paid_premium_count() AS n'), 4);
    const grant = await grantAs('service_role', null, scholarId);
    assert.equal(grant.user_id, scholarId);
    assert.equal(grant.source, 'organizacion');
    const term = (await db.query(
      `SELECT starts_at, ends_at, (ends_at = starts_at + interval '12 months') AS twelve_months
       FROM premium_grants WHERE id=$1`,
      [grant.id]
    )).rows[0];
    assert.equal(term.twelve_months, true);
    assert.equal(await count('SELECT public.user_is_premium($1)::int AS n', [scholarId]), 1);
    assert.equal(await count('SELECT public.plan_account_limit($1) AS n', [scholarId]), 20);
    assert.equal(await count('SELECT public.paid_premium_count() AS n'), 4);
    assert.equal(await count('SELECT public.active_premium_scholarship_count() AS n'), 1);
  });

  await test('a live scholarship does not count as paid and fills the quota until the next four payments', async () => {
    await rejectsPlan(() => grantAs('service_role', null, scholarId), 'premium_scholarship_already_active');
    const extraId = '66666666-6666-4666-8666-666666666666';
    await db.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)', [extraId, 'test-scholar-2@zarix.invalid']);
    for (let i = 4; i < 7; i += 1) await markPaid(paidIds[i], i + 1);
    assert.equal(await count('SELECT public.paid_premium_count() AS n'), 7);
    await rejectsPlan(() => grantAs('service_role', null, extraId), 'premium_scholarship_quota');
    await markPaid(paidIds[7], 8);
    assert.equal(await count('SELECT public.paid_premium_count() AS n'), 8);
    const second = await grantAs('service_role', null, extraId, 'postulacion');
    assert.equal(second.source, 'postulacion');
    await rejectsPlan(() => grantAs('service_role', null, paidIds[0]), 'premium_scholarship_already_paid');
  });

  await test('an expired or revoked scholarship returns the account to Free without deleting data', async () => {
    await db.query(
      `UPDATE premium_grants SET starts_at=now()-interval '13 months', ends_at=now()-interval '1 month'
       WHERE user_id=$1 AND revoked_at IS NULL`,
      [scholarId]
    );
    assert.equal(await count('SELECT public.user_is_premium($1)::int AS n', [scholarId]), 0);
    assert.equal(await count('SELECT public.plan_account_limit($1) AS n', [scholarId]), 3);
    const extraGrant = (await db.query(
      'SELECT id FROM premium_grants WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1',
      ['66666666-6666-4666-8666-666666666666']
    )).rows[0];
    await db.query('UPDATE premium_grants SET revoked_at=now() WHERE id=$1', [extraGrant.id]);
    assert.equal(
      await count('SELECT public.user_is_premium($1)::int AS n', ['66666666-6666-4666-8666-666666666666']),
      0
    );
    assert.equal(await count('SELECT count(*) AS n FROM premium_grants'), 2);
  });
} finally {
  await db.close();
}

console.log(JSON.stringify({
  engine: 'PGlite (isolated plan limits)',
  passed: results.filter((row) => row.status === 'PASS').length,
  total: results.length,
  results,
}, null, 2));
if (results.some((row) => row.status === 'FAIL')) process.exitCode = 1;
