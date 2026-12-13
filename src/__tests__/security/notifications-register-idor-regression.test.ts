/**
 * @jest-environment node
 *
 * SECURITY REGRESSION TEST (audit 261213-wave2)
 *
 * DELETE /api/notifications/register previously deleted device_tokens by token
 * value alone (`WHERE expo_token = ? OR apns_token = ? OR fcm_token = ?`) with no
 * user scoping. Any authenticated caller could unregister another user's device
 * by supplying a known token value, silently killing their push notifications.
 *
 * The fix scopes deletion to the authenticated user:
 *   `... AND user_id = ?` bound to the session user id.
 *
 * These tests run the real route against an in-memory SQLite database (via
 * SqliteD1Adapter) so the SQL predicate itself is exercised — the billing
 * mock harness matches on token only and cannot prove user scoping.
 */

import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import * as dbModule from '@/lib/db';
import { SqliteD1Adapter } from '@/lib/ledger';
import {
  POST as notificationsPost,
  DELETE as notificationsDelete,
} from '@/app/api/notifications/register/route';

const USER_A = { id: 'usr_idor_a', email: 'a@apex-os.com' };
const USER_B = { id: 'usr_idor_b', email: 'b@apex-os.com' };

function bearerRequest(
  method: 'POST' | 'DELETE',
  body: Record<string, unknown>,
  token: string | null
): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return new NextRequest('https://apex-os.com/api/notifications/register', {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

describe('SECURITY: notifications/register DELETE is user-scoped (IDOR regression)', () => {
  let sqlite: Database.Database;
  let db: SqliteD1Adapter;

  const tokenOwnedByA = 'ExponentPushToken[userA_device_token]';
  const tokenOwnedByB = 'ExponentPushToken[userB_device_token]';

  beforeEach(() => {
    sqlite = new Database(':memory:');

    const migrationsDir = path.join(process.cwd(), 'src', 'database', 'migrations');
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, '001_initial_schema_d1.sql'), 'utf8'));
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, '020_billing_mobile_enhancements.sql'), 'utf8'));

    // Minimal sessions table (Better Auth D1 session validation fallback path).
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    for (const user of [USER_A, USER_B]) {
      sqlite
        .prepare('INSERT INTO users (id, email) VALUES (?, ?)')
        .run(user.id, user.email);
      sqlite
        .prepare('INSERT INTO profiles (id, email, role) VALUES (?, ?, ?)')
        .run(user.id, user.email, 'shopper');
      sqlite
        .prepare('INSERT INTO sessions (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
        .run(`sess_${user.id}`, user.id, `tok_${user.id}`, futureIso);
    }

    // Device tokens: one per user, keyed by expo_token.
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO device_tokens (id, user_id, platform, expo_token, is_active, created_at, updated_at)
         VALUES (?, ?, 'ios', ?, 1, ?, ?)`
      )
      .run('dt_a', USER_A.id, tokenOwnedByA, now, now);
    sqlite
      .prepare(
        `INSERT INTO device_tokens (id, user_id, platform, expo_token, is_active, created_at, updated_at)
         VALUES (?, ?, 'ios', ?, 1, ?, ?)`
      )
      .run('dt_b', USER_B.id, tokenOwnedByB, now, now);

    db = new SqliteD1Adapter(sqlite);
    jest.spyOn(dbModule, 'getDB').mockReturnValue(db as unknown as dbModule.D1Database);
    (globalThis as unknown as { DB?: unknown }).DB = db;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete (globalThis as unknown as { DB?: unknown }).DB;
    sqlite.close();
  });

  function tokenRow(id: string) {
    return sqlite.prepare('SELECT * FROM device_tokens WHERE id = ?').get(id);
  }

  it('rejects cross-user deletion: user A cannot unregister user B device token', async () => {
    const res = await notificationsDelete(
      bearerRequest('DELETE', { token: tokenOwnedByB }, `tok_${USER_A.id}`)
    );

    // Idempotent 200 response is fine, but the victim's row MUST survive.
    expect(res.status).toBe(200);
    expect(tokenRow('dt_b')).toBeDefined();
    expect(tokenRow('dt_b')?.user_id).toBe(USER_B.id);
  });

  it('allows own-token deletion: user A unregisters user A device token', async () => {
    const res = await notificationsDelete(
      bearerRequest('DELETE', { token: tokenOwnedByA }, `tok_${USER_A.id}`)
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; removed: boolean };
    expect(body.success).toBe(true);
    expect(body.removed).toBe(true);
    expect(tokenRow('dt_a')).toBeUndefined();
    // Victim-adjacent row untouched
    expect(tokenRow('dt_b')).toBeDefined();
  });

  it('scopes deletion by apns/fcm token columns too (no column bypass)', async () => {
    // Register an APNs token for user B, then attempt deletion by user A
    // supplying the same value under apnsToken.
    const apnsToken = 'a'.repeat(64);
    sqlite
      .prepare(
        `INSERT INTO device_tokens (id, user_id, platform, apns_token, is_active, created_at, updated_at)
         VALUES (?, ?, 'ios', ?, 1, ?, ?)`
      )
      .run('dt_b_apns', USER_B.id, apnsToken, new Date().toISOString(), new Date().toISOString());

    const res = await notificationsDelete(
      bearerRequest('DELETE', { apnsToken }, `tok_${USER_A.id}`)
    );
    expect(res.status).toBe(200);
    expect(tokenRow('dt_b_apns')).toBeDefined();
  });

  it('still requires authentication for DELETE (401 without session)', async () => {
    const res = await notificationsDelete(
      bearerRequest('DELETE', { token: tokenOwnedByA }, null)
    );
    expect(res.status).toBe(401);
    expect(tokenRow('dt_a')).toBeDefined();
  });

  it('POST registration still binds tokens to the session user (sanity)', async () => {
    const res = await notificationsPost(
      bearerRequest(
        'POST',
        { expoToken: 'ExponentPushToken[userA_new_device]', platform: 'ios' },
        `tok_${USER_A.id}`
      )
    );
    expect(res.status).toBe(200);

    const row = sqlite
      .prepare('SELECT user_id FROM device_tokens WHERE expo_token = ?')
      .get('ExponentPushToken[userA_new_device]') as { user_id: string } | undefined;
    expect(row?.user_id).toBe(USER_A.id);
  });
});