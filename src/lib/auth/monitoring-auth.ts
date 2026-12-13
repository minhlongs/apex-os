/**
 * src/lib/auth/monitoring-auth.ts
 *
 * Shared auth guard for /api/monitoring/* routes (audit 261213).
 *
 * These routes are called two ways:
 *   1. Admin dashboard (src/app/admin/monitoring/page.tsx) — browser session cookie.
 *   2. Cloudflare cron / internal tooling — `Authorization: Bearer $CRON_SECRET`.
 *
 * Both must be valid; anything else is rejected. The guard FAILS CLOSED:
 * when CRON_SECRET is unset, bearer auth is impossible and only a valid
 * admin session passes (previously an unset secret made routes fully open).
 */

import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth/session-helper';
import { resolveDatabase } from '@/lib/auth/session-helper';

export interface MonitoringAuthSuccess {
  authorized: true;
  userId: string;
  response?: undefined;
}

export interface MonitoringAuthFailure {
  authorized: false;
  response: NextResponse;
  userId?: undefined;
}

export type MonitoringAuthResult = MonitoringAuthSuccess | MonitoringAuthFailure;

const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);

function unauthorized(): MonitoringAuthFailure {
  return {
    authorized: false,
    response: NextResponse.json(
      { success: false, error: 'Unauthorized' },
      { status: 401 }
    ),
  };
}

/** Constant-time string compare for the bearer secret. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verify the request is either a valid admin session or carries the
 * configured CRON_SECRET bearer token.
 */
export async function verifyMonitoringAccess(
  request: Request
): Promise<MonitoringAuthResult> {
  const db = resolveDatabase();
  if (!db) {
    return {
      authorized: false,
      response: NextResponse.json(
        { success: false, error: 'Database not configured' },
        { status: 503 }
      ),
    };
  }

  // Path A: cron / internal bearer secret (fail closed when unset)
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || '';
  if (cronSecret && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token && safeEqual(token, cronSecret)) {
      return { authorized: true, userId: 'cron' };
    }
    // A malformed/wrong bearer is a rejection, not a fallthrough to sessions.
    return unauthorized();
  }

  // Path B: admin session (cookie or bearer session token)
  let user: { id: string; email?: string } | null = null;
  try {
    user = await getAuthenticatedUser(request, db);
  } catch {
    user = null;
  }
  if (!user || !user.id) {
    return unauthorized();
  }

  let role: string | null = null;
  try {
    const profile = await db
      .prepare('SELECT role FROM profiles WHERE id = ?')
      .bind(user.id)
      .first<{ role: string | null }>();
    role = profile?.role ?? null;
  } catch {
    // Fail closed on role lookup errors.
    return unauthorized();
  }

  if (!role || !ADMIN_ROLES.has(role.toLowerCase().trim())) {
    return {
      authorized: false,
      response: NextResponse.json(
        { success: false, error: 'Forbidden: Admin access required' },
        { status: 403 }
      ),
    };
  }

  return { authorized: true, userId: user.id };
}