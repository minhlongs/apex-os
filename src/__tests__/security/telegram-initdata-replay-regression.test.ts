/**
 * @jest-environment node
 *
 * Audit 261213-wave2 regression: Telegram initData replay protection.
 *
 * `verifyTelegramInitData` only enforced auth_date *freshness*. A captured
 * initData blob therefore stayed cryptographically valid for its whole 24h
 * window and could be replayed to mint fresh 30-day sessions -- and, before
 * this wave, to re-bind a payout wallet. These tests pin the closure: a verified
 * initData payload is claimable exactly once, future-dated auth_date is
 * rejected, and a genuinely fresh payload still authenticates.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import * as dbModule from '@/lib/db';
import { SqliteD1Adapter } from '@/lib/ledger';
import {
  signTelegramInitData,
  verifyTelegramInitData,
  buildTelegramInitDataNonceKey,
  claimTelegramInitDataNonce,
  releaseTelegramInitDataNonce,
} from '@/lib/telegram/crypto';
import { POST as telegramAuthPost } from '@/app/api/auth/telegram/route';

const BOT_TOKEN = 'test_bot_token';

describe('Telegram initData replay protection (audit 261213-wave2)', () => {
  let sqlite: Database.Database;
  let db: SqliteD1Adapter;

  const originalEnv = { ...process.env };

  function telegramPost(initData: string, extra: Record<string, unknown> = {}): NextRequest {
    return new NextRequest('https://apexos.app/api/auth/telegram', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Not a hard-blocked geo-fence jurisdiction (SG/US/EEA/CN/... are 451).
        'cf-ipcountry': 'TH',
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({ initData, ...extra }),
    });
  }

  beforeEach(() => {
    sqlite = new Database(':memory:');
    const migrationsDir = path.join(process.cwd(), 'src', 'database', 'migrations');
    for (const file of [
      '001_initial_schema.sql',
      '002_auth_tables.sql',
      '003_affiliate_schema.sql',
      '009_tracking_optimization.sql',
      '020_billing_mobile_enhancements.sql',
      '024_kyc_compliance_schema.sql',
      '026_telegram_mini_app.sql',
      '028_ascendancy_audit_core.sql',
      '032_persistent_d1_rate_limits.sql',
    ]) {
      sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    db = new SqliteD1Adapter(sqlite);
    (globalThis as unknown as { DB?: unknown }).DB = db;
    jest.spyOn(dbModule, 'getDB').mockReturnValue(db as unknown as dbModule.D1Database);

    process.env.NODE_ENV = 'test';
    process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
    delete process.env.APP_ENV;
    delete process.env.APEX_ENVIRONMENT;
    delete process.env.ENFORCE_ASCENDANCY_GUARDS;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    sqlite.close();
  });

  it('rejects a replayed initData blob on second use', async () => {
    const initData = await signTelegramInitData(
      { user: { id: 424242, first_name: 'Replay' }, auth_date: Math.floor(Date.now() / 1000) },
      BOT_TOKEN
    );

    const first = await telegramAuthPost(telegramPost(initData));
    expect(first.status).toBe(200);

    const second = await telegramAuthPost(telegramPost(initData));
    expect(second.status).toBe(401);
    const body = (await second.json()) as { code?: string; success?: boolean };
    expect(body.success).toBe(false);
    expect(body.code).toBe('INITDATA_REPLAY_DETECTED');

    // Exactly one session was minted for the replayed identity.
    const sessions = sqlite
      .prepare('SELECT COUNT(*) AS n FROM telegram_users WHERE telegram_id = ?')
      .get('424242') as { n: number };
    expect(sessions.n).toBe(1);
  });

  it('rejects initData whose auth_date is in the future beyond clock skew', async () => {
    const futureInitData = await signTelegramInitData(
      {
        user: { id: 424243, first_name: 'Future' },
        auth_date: Math.floor(Date.now() / 1000) + 60 * 60,
      },
      BOT_TOKEN
    );

    const res = await telegramAuthPost(telegramPost(futureInitData));
    expect(res.status).toBe(401);

    // The blob was never accepted, so it must not have been burned either
    // (the nonce table is created lazily on first claim).
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'telegram_initdata_nonces'"
      )
      .all() as { name: string }[];
    expect(tables).toHaveLength(0);
  });

  it('still accepts a valid fresh initData payload', async () => {
    const initData = await signTelegramInitData(
      { user: { id: 424244, first_name: 'Fresh' }, auth_date: Math.floor(Date.now() / 1000) },
      BOT_TOKEN
    );

    const res = await telegramAuthPost(telegramPost(initData));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success?: boolean; isNewUser?: boolean };
    expect(body.success).toBe(true);
  });

  it('rejects a tampered payload whose hash no longer matches', async () => {
    const initData = await signTelegramInitData(
      { user: { id: 424245, first_name: 'Tamper' }, auth_date: Math.floor(Date.now() / 1000) },
      BOT_TOKEN
    );
    const tampered = initData.replace('424245', '424999');

    const res = await telegramAuthPost(telegramPost(tampered));
    expect(res.status).toBe(401);

    // A forged payload is rejected at the HMAC layer, before any nonce is claimed.
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'telegram_initdata_nonces'"
      )
      .all() as { name: string }[];
    expect(tables).toHaveLength(0);
  });

  it('does not route wallet binding through a direct profiles write', async () => {
    const initData = await signTelegramInitData(
      { user: { id: 424246, first_name: 'Wallet' }, auth_date: Math.floor(Date.now() / 1000) },
      BOT_TOKEN
    );

    const res = await telegramAuthPost(
      telegramPost(initData, {
        wallet_address: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
        preferred_chain: 'stellar',
      })
    );

    const profile = sqlite
      .prepare('SELECT wallet_address FROM profiles WHERE wallet_address IS NOT NULL')
      .all() as { wallet_address: string }[];
    expect(profile).toHaveLength(0);

    // The wallet landed as a timelocked proposal, not as a live payout address.
    const pending = sqlite
      .prepare(
        "SELECT status FROM wallet_change_requests WHERE profile_id IN (SELECT id FROM profiles WHERE email LIKE 'tg_424246%')"
      )
      .all() as { status: string }[];
    expect(res.status).toBeLessThan(500);
    if (res.status === 200) {
      expect(pending.map((row) => row.status)).toContain('PENDING_TIMELOCK');
    }
  });

  describe('nonce store unit behaviour', () => {
    it('claims a nonce exactly once and fails closed with no store', async () => {
      const key = buildTelegramInitDataNonceKey('a1b2c3');

      const first = await claimTelegramInitDataNonce(key, { db });
      expect(first).toEqual({ claimed: true, reason: 'FIRST_USE' });

      const second = await claimTelegramInitDataNonce(key, { db });
      expect(second).toEqual({ claimed: false, reason: 'REPLAY_DETECTED' });

      const noStore = await claimTelegramInitDataNonce('deadbeef', { db: null });
      expect(noStore).toEqual({ claimed: false, reason: 'STORE_UNAVAILABLE' });
    });

    it('releases a claimed nonce so a transient fault does not lock out the user', async () => {
      const key = buildTelegramInitDataNonceKey('ff00ff');
      expect((await claimTelegramInitDataNonce(key, { db })).claimed).toBe(true);

      await releaseTelegramInitDataNonce(key, { db });
      expect((await claimTelegramInitDataNonce(key, { db })).claimed).toBe(true);
    });

    it('verifies signature and freshness independently of dedup', async () => {
      const initData = await signTelegramInitData(
        {
          user: { id: 7, first_name: 'Crypto' },
          auth_date: Math.floor(Date.now() / 1000),
        },
        BOT_TOKEN
      );

      // The same blob verifies twice at the crypto layer -- dedup is a separate,
      // route-level control. This documents that the HMAC itself is unchanged.
      const a = await verifyTelegramInitData(initData, BOT_TOKEN);
      const b = await verifyTelegramInitData(initData, BOT_TOKEN);
      expect(a.isValid).toBe(true);
      expect(b.isValid).toBe(true);

      const params = new URLSearchParams(initData);
      const tampered = new URLSearchParams(initData);
      tampered.set('user', JSON.stringify({ id: 999, first_name: 'Attacker' }));
      const bad = await verifyTelegramInitData(tampered.toString(), BOT_TOKEN);
      expect(bad.isValid).toBe(false);
      expect(params.get('hash')).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});