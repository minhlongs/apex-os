/**
 * @jest-environment node
 *
 * Regression tests (audit 261213-wave2): durable replay protection and
 * timestamp freshness on the money-path webhooks.
 *
 * 1. Exchange webhooks: a replayed (already-claimed) nonce is rejected with
 *    409 POTENTIAL_REPLAY_ATTACK even though the signature is valid. The
 *    claim lives in D1 (`webhook_replay_nonces`), so this runs against a
 *    real SQLite database through SqliteD1Adapter -- an in-memory Map would
 *    not prove durability across Workers isolates.
 * 2. Exchange webhooks: when the nonce claim cannot be proven (store error),
 *    the route fails CLOSED with 409 instead of processing the trade.
 * 3. Exchange webhooks: a future timestamp beyond the 5-minute window is
 *    rejected with 400 TIMESTAMP_OUTSIDE_WINDOW.
 * 4. Exchange webhooks: a missing provider secret rejects with 401 -- no
 *    test-secret fallback in the signature path.
 * 5. Legacy NOWPayments IPN: a replayed confirmation is deduped by the
 *    durable conditional-UPDATE claim (second delivery: 200 deduped, exactly
 *    one tier_activations row, one receipt email), and a late failed/expired
 *    IPN can never demote a confirmed payment.
 */

jest.mock('@/lib/auth/auth-factory', () => ({
  createAuth: jest.fn(() => ({
    api: {
      getSession: jest.fn(async () => null),
    },
  })),
}));

import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import * as dbModule from '@/lib/db';
import type { D1Database } from '@/lib/db';
import { SqliteD1Adapter } from '@/lib/ledger';
import { POST as exchangePost } from '@/app/api/webhooks/exchange/route';
import { POST as ipnPost } from '@/app/api/webhooks/ipn/route';
import { sortObjectKeys } from '@/lib/billing/ipn-signature';

const EXCHANGE_SECRET = 'replay-regression-binance-secret-3';
const IPN_SECRET = 'replay-regression-ipn-secret-3456';

function signBinance(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function signIpn(payload: unknown, secret: string): string {
  const canonical = JSON.stringify(sortObjectKeys(payload));
  return createHmac('sha512', secret).update(canonical, 'utf8').digest('hex');
}

function buildBinanceRequest(rawBody: string, secret: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/webhooks/exchange', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-binance-signature': signBinance(rawBody, secret),
    },
    body: rawBody,
  });
}

function binancePayload(orderId: string, eventTimeMs: number): string {
  return JSON.stringify({
    e: 'executionReport',
    E: eventTimeMs,
    u: 'replay-regression-user',
    o: {
      s: 'BTCUSDT',
      S: 'BUY',
      i: orderId,
      c: `client-${orderId}`,
      l: '0.01',
      L: '50000',
      n: '0.001',
      N: 'BTC',
      T: eventTimeMs,
    },
  });
}

/**
 * Minimal schema for the exchange route: the route claims its nonce in D1
 * (table auto-created by ensureWebhookNonceSchema) and then looks up a deal;
 * an empty deals table makes the first delivery a clean 200 "no matching
 * deal" while leaving the nonce durably claimed.
 */
function createExchangeDb(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE deals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      exchange TEXT,
      cashback_percent REAL,
      default_commission_rate REAL DEFAULT 0.10,
      is_active INTEGER DEFAULT 1,
      starts_at TEXT,
      ends_at TEXT
    );
  `);
  return sqlite;
}

describe('Exchange webhook durable replay gate (audit 261213-wave2)', () => {
  const originalEnv = { ...process.env };
  let sqlite: Database.Database;
  let adapter: SqliteD1Adapter;

  beforeEach(() => {
    process.env.BINANCE_WEBHOOK_SECRET = EXCHANGE_SECRET;
    delete process.env.APP_ENV;
    delete process.env.ENFORCE_ASCENDANCY_GUARDS;
    sqlite = createExchangeDb();
    adapter = new SqliteD1Adapter(sqlite);
    (globalThis as unknown as { DB?: unknown }).DB = adapter;
    jest.spyOn(dbModule, 'getDB').mockReturnValue(adapter as unknown as dbModule.D1Database);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    sqlite.close();
    delete (globalThis as unknown as { DB?: unknown }).DB;
  });

  it('rejects a replayed signed webhook with 409 after the nonce was claimed', async () => {
    const rawBody = binancePayload('replay-order-1', Date.now());

    const first = await exchangePost(buildBinanceRequest(rawBody, EXCHANGE_SECRET));
    // No matching deal, so the route answers 200 skipped -- but the durable
    // nonce claim for BTCUSDT:replay-order-1 is already committed.
    expect(first.status).toBe(200);

    const replay = await exchangePost(buildBinanceRequest(rawBody, EXCHANGE_SECRET));
    expect(replay.status).toBe(409);
    const body = (await replay.json()) as { error?: { code?: string } };
    expect(JSON.stringify(body)).toContain('REPLAY');

    // The claim is durable: exactly one row in the nonce table.
    const rows = sqlite
      .prepare(`SELECT COUNT(*) AS n FROM webhook_replay_nonces WHERE source = 'binance'`)
      .get() as { n: number };
    expect(rows.n).toBe(1);
  });

  it('fails closed with 409 when the nonce claim cannot be proven', async () => {
    // A store that errors on every statement: the claim cannot be recorded,
    // so the route must reject rather than process an unverifiable delivery.
    const brokenDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => {
            throw new Error('d1 unavailable');
          },
          all: async () => {
            throw new Error('d1 unavailable');
          },
          run: async () => {
            throw new Error('d1 unavailable');
          },
        }),
      }),
      batch: async () => {
        throw new Error('d1 unavailable');
      },
      dump: async () => new Uint8Array(),
    } as unknown as D1Database;

    (globalThis as unknown as { DB?: unknown }).DB = brokenDb;
    jest.spyOn(dbModule, 'getDB').mockReturnValue(brokenDb);

    const rawBody = binancePayload('failclosed-order-1', Date.now());
    const response = await exchangePost(buildBinanceRequest(rawBody, EXCHANGE_SECRET));
    expect(response.status).toBe(409);
  });

  it('rejects a future timestamp beyond the 5-minute window with 400', async () => {
    const futureMs = Date.now() + 10 * 60 * 1000;
    const rawBody = binancePayload('future-order-1', futureMs);

    const response = await exchangePost(buildBinanceRequest(rawBody, EXCHANGE_SECRET));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(JSON.stringify(body)).toContain('TIMESTAMP');

    // A rejected delivery must not consume the nonce: the same order with a
    // fresh timestamp is still claimable.
    const fresh = await exchangePost(
      buildBinanceRequest(binancePayload('future-order-1', Date.now()), EXCHANGE_SECRET)
    );
    expect(fresh.status).toBe(200);
  });

  it('rejects with 401 when the provider secret is not configured (no fallback)', async () => {
    delete process.env.BINANCE_WEBHOOK_SECRET;

    const rawBody = binancePayload('nosecret-order-1', Date.now());
    const response = await exchangePost(buildBinanceRequest(rawBody, EXCHANGE_SECRET));
    expect(response.status).toBe(401);
  });
});

describe('Legacy NOWPayments IPN durable idempotency (audit 261213-wave2)', () => {
  const originalEnv = { ...process.env };
  let sqlite: Database.Database;
  let adapter: SqliteD1Adapter;

  beforeEach(() => {
    process.env.NOWPAYMENTS_IPN_SECRET = IPN_SECRET;
    delete process.env.NOWPAYMENTS_API_KEY;

    sqlite = new Database(':memory:');
    const migrationsDir = path.join(process.cwd(), 'src', 'database', 'migrations');
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, '012_billing_payments.sql'), 'utf8'));
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, '018_email_queue.sql'), 'utf8'));

    // profiles fixture: the route reads tier/plan/email and writes the
    // activated tier back. Declared without the legacy plan CHECK constraint
    // so the tier-activation write is not blocked by an unrelated schema
    // artifact of the test fixture.
    sqlite.exec(`
      CREATE TABLE profiles (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        tier TEXT DEFAULT 'BASIC',
        plan TEXT DEFAULT 'free',
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
    sqlite
      .prepare(`INSERT INTO profiles (id, email, tier, plan) VALUES (?, ?, ?, ?)`)
      .run('usr-ipn-replay-1', 'buyer@apex.test', 'BASIC', 'free');
    sqlite
      .prepare(
        `INSERT INTO payments (id, payment_id, status, user_id, plan, amount, currency)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run('pay-row-1', 'ipn-replay-1', 'pending', 'usr-ipn-replay-1', 'premium', 29, 'USDT');

    adapter = new SqliteD1Adapter(sqlite);
    (globalThis as unknown as { DB?: unknown }).DB = adapter;
    jest.spyOn(dbModule, 'getDB').mockReturnValue(adapter as unknown as dbModule.D1Database);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    sqlite.close();
    delete (globalThis as unknown as { DB?: unknown }).DB;
  });

  function buildIpnRequest(payload: Record<string, unknown>): NextRequest {
    const rawBody = JSON.stringify(payload);
    return new NextRequest('http://localhost:3000/api/webhooks/ipn', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nowpayments-sig': signIpn(payload, IPN_SECRET),
      },
      body: rawBody,
    });
  }

  it('dedupes a replayed confirmation: one tier activation, one receipt', async () => {
    const payload = {
      payment_id: 'ipn-replay-1',
      payment_status: 'confirmed',
      price_amount: 29,
      price_currency: 'USD',
      plan: 'PREMIUM',
    };

    const first = await ipnPost(buildIpnRequest(payload));
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { processed?: boolean; deduped?: boolean };
    expect(firstBody.processed).toBe(true);
    expect(firstBody.deduped).toBeUndefined();

    // Tier activation ran exactly once.
    const activationsAfterFirst = sqlite
      .prepare(`SELECT COUNT(*) AS n FROM tier_activations WHERE payment_id = ?`)
      .get('ipn-replay-1') as { n: number };
    expect(activationsAfterFirst.n).toBe(1);
    const profileAfterFirst = sqlite
      .prepare(`SELECT tier FROM profiles WHERE id = ?`)
      .get('usr-ipn-replay-1') as { tier: string };
    expect(profileAfterFirst.tier).toBe('PREMIUM');

    // Replay: same signed payload delivered again.
    const replay = await ipnPost(buildIpnRequest(payload));
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { processed?: boolean; deduped?: boolean };
    expect(replayBody.deduped).toBe(true);
    expect(replayBody.processed).toBeUndefined();

    const activationsAfterReplay = sqlite
      .prepare(`SELECT COUNT(*) AS n FROM tier_activations WHERE payment_id = ?`)
      .get('ipn-replay-1') as { n: number };
    expect(activationsAfterReplay.n).toBe(1);

    const emails = sqlite
      .prepare(`SELECT COUNT(*) AS n FROM email_queue WHERE user_id = ?`)
      .get('usr-ipn-replay-1') as { n: number };
    expect(emails.n).toBe(1);
  });

  it('never demotes a confirmed payment via a late failed/expired IPN', async () => {
    const confirmPayload = {
      payment_id: 'ipn-replay-1',
      payment_status: 'confirmed',
      plan: 'PREMIUM',
    };
    const confirmed = await ipnPost(buildIpnRequest(confirmPayload));
    expect(confirmed.status).toBe(200);

    const failed = await ipnPost(
      buildIpnRequest({ payment_id: 'ipn-replay-1', payment_status: 'failed' })
    );
    expect(failed.status).toBe(200);

    const row = sqlite
      .prepare(`SELECT status FROM payments WHERE payment_id = ?`)
      .get('ipn-replay-1') as { status: string };
    expect(row.status).toBe('confirmed');
  });

  it('reprocesses a confirmed payment whose tier activation never completed', async () => {
    // Simulate the wave-2 regression window: the durable claim committed
    // status='confirmed' but the tier-activation batch failed, leaving the
    // payment confirmed with NO tier_activations row. The next delivery must
    // complete the upgrade instead of deduping a paid customer away.
    sqlite
      .prepare(
        `INSERT INTO payments (id, payment_id, status, user_id, plan, amount, currency)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run('pay-row-2', 'ipn-replay-2', 'confirmed', 'usr-ipn-replay-1', 'premium', 29, 'USDT');

    const payload = {
      payment_id: 'ipn-replay-2',
      payment_status: 'confirmed',
      price_amount: 29,
      price_currency: 'USD',
      plan: 'PREMIUM',
    };

    const res = await ipnPost(buildIpnRequest(payload));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { processed?: boolean; deduped?: boolean };
    expect(body.processed).toBe(true);
    expect(body.deduped).toBeUndefined();

    const activations = sqlite
      .prepare(`SELECT COUNT(*) AS n FROM tier_activations WHERE payment_id = ?`)
      .get('ipn-replay-2') as { n: number };
    expect(activations.n).toBe(1);

    // A subsequent replay now dedupes normally (activation row exists).
    const replay = await ipnPost(buildIpnRequest(payload));
    const replayBody = (await replay.json()) as { processed?: boolean; deduped?: boolean };
    expect(replayBody.deduped).toBe(true);
  });
});