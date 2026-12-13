/**
 * @jest-environment node
 *
 * Audit 261213-wave2 regression: 48-hour payout-wallet timelock bypass closure.
 *
 * Before this wave, `POST /api/profile/wallet` and `DELETE /api/profile/wallet`
 * fell back to a direct `UPDATE profiles SET wallet_address = ...` whenever
 * `isAscendancyGuardActive()` reported inactive. That guard is derived from
 * NODE_ENV/APP_ENV plus a `sqlite_master` probe that swallows its own errors, so
 * it can report "inactive" against a healthy production database -- and when it
 * did, a freshly bound wallet had no `wallet_change_requests` row, which means
 * `isWalletUnlockedForPayout()` saw nothing pending and the address was
 * withdrawable immediately. The same guard-conditional direct write existed in
 * the Telegram Mini App auth route.
 *
 * These tests pin the closed behaviour: every payout-wallet write goes through
 * the timelock service, and maturity is decided from `unlock_at` vs the server
 * clock rather than from anything the client supplies.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import * as dbModule from '@/lib/db';
import { SqliteD1Adapter } from '@/lib/ledger';
import {
  POST as profileWalletPost,
  DELETE as profileWalletDelete,
} from '@/app/api/profile/wallet/route';
import { PATCH as timelockPatch } from '@/app/api/profile/wallet/timelock/route';

const STELLAR_ADDRESS = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const STELLAR_ADDRESS_TWO = 'GB6ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

describe('Wallet 48h timelock bypass closure (audit 261213-wave2)', () => {
  let sqlite: Database.Database;
  let db: SqliteD1Adapter;

  const originalEnv = { ...process.env };

  const authHeaders = {
    authorization: 'Bearer tok_user_wt_1',
    'content-type': 'application/json',
  };

  function walletPost(body: Record<string, unknown>): NextRequest {
    return new NextRequest('https://apexos.app/api/profile/wallet', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(body),
    });
  }

  function readWallet(): { wallet_address: string | null; preferred_chain: string | null } {
    return sqlite
      .prepare('SELECT wallet_address, preferred_chain FROM profiles WHERE id = ?')
      .get('usr_wt_1') as { wallet_address: string | null; preferred_chain: string | null };
  }

  beforeEach(() => {
    sqlite = new Database(':memory:');
    const migrationsDir = path.join(process.cwd(), 'src', 'database', 'migrations');
    for (const file of [
      '001_initial_schema_d1.sql',
      '003_affiliate_schema.sql',
      '009_tracking_optimization.sql',
      '020_billing_mobile_enhancements.sql',
      '024_kyc_compliance_schema.sql',
      '028_ascendancy_audit_core.sql',
      '031_ascendancy_phase2_ui_and_poller.sql',
      '032_persistent_d1_rate_limits.sql',
    ]) {
      sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);

    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    sqlite
      .prepare('INSERT INTO profiles (id, email, role, referral_code) VALUES (?, ?, ?, ?)')
      .run('usr_wt_1', 'wallet-timelock@apex.test', 'shopper', 'USRWT01');
    sqlite
      .prepare('INSERT INTO sessions (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
      .run('sess_wt_1', 'usr_wt_1', 'tok_user_wt_1', futureIso);

    db = new SqliteD1Adapter(sqlite);
    (globalThis as unknown as { DB?: unknown }).DB = db;
    jest.spyOn(dbModule, 'getDB').mockReturnValue(db as unknown as dbModule.D1Database);

    // Deliberately NOT production: the pre-fix code took the untimelocked
    // direct-write branch on exactly this runtime classification.
    process.env.NODE_ENV = 'test';
    delete process.env.APP_ENV;
    delete process.env.APEX_ENVIRONMENT;
    delete process.env.ENFORCE_ASCENDANCY_GUARDS;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    sqlite.close();
  });

  it('never writes profiles.wallet_address directly on POST, even when the Ascendancy guard probes inactive', async () => {
    // Remove the sentinel table so `isAscendancyGuardActive()` resolves to
    // false -- the exact condition that used to open the direct-write branch.
    sqlite.exec('DROP TABLE wallet_change_requests;');

    const res = await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS, preferred_chain: 'stellar' })
    );

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(readWallet().wallet_address).toBeNull();
    expect(readWallet().preferred_chain).not.toBe('stellar');
  });

  it('proposes a 48h timelocked change instead of binding immediately', async () => {
    const res = await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS, preferred_chain: 'stellar' })
    );

    expect(res.status).toBe(202);
    const payload = (await res.json()) as { timelocked?: boolean; unlockAt?: string };
    expect(payload.timelocked).toBe(true);
    expect(payload.unlockAt).toBeTruthy();

    // The payout destination must not move until the timelock matures.
    expect(readWallet().wallet_address).toBeNull();

    const pending = sqlite
      .prepare(
        "SELECT status, unlock_at FROM wallet_change_requests WHERE profile_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get('usr_wt_1') as { status: string; unlock_at: string };
    expect(pending.status).toBe('PENDING_TIMELOCK');

    const unlockMs = Date.parse(pending.unlock_at);
    const expectedMs = Date.now() + 48 * 3600 * 1000;
    expect(Math.abs(unlockMs - expectedMs)).toBeLessThan(5 * 60 * 1000);
  });

  it('rejects self-confirmation before the timelock matures and applies it only afterwards', async () => {
    await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS, preferred_chain: 'stellar' })
    );

    const requestId = (sqlite
      .prepare(
        'SELECT id FROM wallet_change_requests WHERE profile_id = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get('usr_wt_1') as { id: string }).id;

    // Self-confirm attempt: must be refused while immature.
    const premature = await timelockPatch(
      new NextRequest('https://apexos.app/api/profile/wallet/timelock', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ requestId, action: 'activate' }),
      })
    );
    expect(premature.status).toBe(409);
    expect(readWallet().wallet_address).toBeNull();

    // A client-supplied maturity timestamp must not be able to shortcut the wait.
    const forged = await timelockPatch(
      new NextRequest('https://apexos.app/api/profile/wallet/timelock', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({
          requestId,
          action: 'activate',
          nowIso: new Date(Date.now() + 49 * 3600 * 1000).toISOString(),
          unlock_at: new Date(Date.now() - 3600_000).toISOString(),
        }),
      })
    );
    expect(forged.status).toBe(409);
    expect(readWallet().wallet_address).toBeNull();

    // Once 48h have genuinely elapsed (server clock vs stored unlock_at), the
    // owner may activate.
    sqlite
      .prepare('UPDATE wallet_change_requests SET unlock_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), requestId);

    const matured = await timelockPatch(
      new NextRequest('https://apexos.app/api/profile/wallet/timelock', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ requestId, action: 'activate' }),
      })
    );
    expect(matured.status).toBe(200);
    expect(readWallet().wallet_address).toBe(STELLAR_ADDRESS);
  });

  it('keeps the previously activated wallet in place while a second change is pending', async () => {
    await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS, preferred_chain: 'stellar' })
    );
    const firstId = (sqlite
      .prepare(
        'SELECT id FROM wallet_change_requests WHERE profile_id = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get('usr_wt_1') as { id: string }).id;
    sqlite
      .prepare('UPDATE wallet_change_requests SET unlock_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), firstId);
    await timelockPatch(
      new NextRequest('https://apexos.app/api/profile/wallet/timelock', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ requestId: firstId, action: 'activate' }),
      })
    );
    expect(readWallet().wallet_address).toBe(STELLAR_ADDRESS);

    // Second change inside the same window must not overwrite the live wallet.
    const second = await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS_TWO, preferred_chain: 'stellar' })
    );
    // The proposal is refused (the live wallet is already bound and pending
    // requests are superseded), but under no circumstance may it land on
    // `profiles.wallet_address`.
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(readWallet().wallet_address).toBe(STELLAR_ADDRESS);
  });

  it('refuses untimelocked unbinding via DELETE /api/profile/wallet', async () => {
    await profileWalletPost(
      walletPost({ wallet_address: STELLAR_ADDRESS, preferred_chain: 'stellar' })
    );
    const requestId = (sqlite
      .prepare(
        'SELECT id FROM wallet_change_requests WHERE profile_id = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get('usr_wt_1') as { id: string }).id;
    sqlite
      .prepare('UPDATE wallet_change_requests SET unlock_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), requestId);
    await timelockPatch(
      new NextRequest('https://apexos.app/api/profile/wallet/timelock', {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ requestId, action: 'activate' }),
      })
    );

    const res = await profileWalletDelete(
      new NextRequest('https://apexos.app/api/profile/wallet', {
        method: 'DELETE',
        headers: authHeaders,
      })
    );

    expect(res.status).toBe(409);
    expect(readWallet().wallet_address).toBe(STELLAR_ADDRESS);
  });

  it('still rejects non-Phase-1 payout chains on every runtime', async () => {
    const res = await profileWalletPost(
      walletPost({
        wallet_address: '0x1111111111111111111111111111111111111111',
        preferred_chain: 'ethereum',
      })
    );

    expect(res.status).toBe(400);
    expect(readWallet().wallet_address).toBeNull();
  });
});