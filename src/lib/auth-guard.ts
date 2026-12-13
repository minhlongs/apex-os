/**
 * Canonical admin guard for /api/admin/* API routes (audit 261213-wave2).
 *
 * Consolidates the divergent admin guards (the old requireAdminRole, the
 * next/headers-based requireAdmin in api/admin/actions.ts, and the inline
 * session+role checks that used to live in individual admin routes) onto a
 * single implementation:
 *
 *   1. Session required — resolved via `getAuthenticatedUser` (Better Auth
 *      session cookie OR bearer token validated against the D1 sessions
 *      table). No session -> 401.
 *   2. Role check — `profiles.role` must be in ADMIN_ROLES
 *      (admin | superadmin | super_admin, case-insensitive), matching the
 *      canonical monitoring (verifyMonitoringAccess) and payout
 *      (verifyAdminPayoutAccess) guards. Missing/unknown role -> 403.
 *   3. Fail closed — DB unavailable -> 503; role lookup error -> 401.
 *   4. Consistent response shape — `{ success: false, code, error }`; no
 *      internal details (stack traces, SQL, env values) ever leak.
 *   5. `Cache-Control: private, no-store` on every guard response (wave-1
 *      pattern: authed/admin responses must never be CDN-cacheable).
 *
 * The previous no-argument fallback (empty Headers + empty cookies) could
 * never resolve a session and silently 401'd every caller — e.g.
 * /api/admin/settings/api-keys GET called `requireAdminRole()` without the
 * request. `request` is now a required parameter, so the compiler rejects
 * argument-less calls.
 *
 * Usage:
 *   const admin = await requireAdminRole(request);
 *   if (!admin.authorized) return admin.response;
 *   // admin.admin.userId / .role / .email
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser, resolveDatabase } from '@/lib/auth/session-helper';

export interface AdminSession {
  userId: string;
  role: string;
  email: string;
}

export interface AdminGuardSuccess {
  authorized: true;
  admin: AdminSession;
  response?: undefined;
}

export interface AdminGuardFailure {
  authorized: false;
  status: 401 | 403 | 503;
  code: string;
  error: string;
  response: NextResponse;
  admin?: undefined;
}

export type AdminGuardResult = AdminGuardSuccess | AdminGuardFailure;

/** Admin-equivalent roles (mirrors verifyMonitoringAccess / verifyAdminPayoutAccess). */
const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

function unauthorized(): AdminGuardFailure {
  return {
    authorized: false,
    status: 401,
    code: 'UNAUTHENTICATED',
    error: 'Unauthorized',
    response: NextResponse.json(
      { success: false, code: 'UNAUTHENTICATED', error: 'Unauthorized' },
      { status: 401, headers: PRIVATE_NO_STORE }
    ),
  };
}

function forbidden(): AdminGuardFailure {
  return {
    authorized: false,
    status: 403,
    code: 'ADMIN_ROLE_REQUIRED',
    error: 'Forbidden: Admin access required',
    response: NextResponse.json(
      { success: false, code: 'ADMIN_ROLE_REQUIRED', error: 'Forbidden: Admin access required' },
      { status: 403, headers: PRIVATE_NO_STORE }
    ),
  };
}

function dbUnavailable(): AdminGuardFailure {
  return {
    authorized: false,
    status: 503,
    code: 'DB_UNAVAILABLE',
    error: 'Database unavailable',
    response: NextResponse.json(
      { success: false, code: 'DB_UNAVAILABLE', error: 'Database unavailable' },
      { status: 503, headers: PRIVATE_NO_STORE }
    ),
  };
}

/**
 * Verify the request carries a valid session whose profile holds an admin
 * role. Returns a discriminated result: on failure, `response` is a
 * consistent 401/403/503 JSON response safe to return directly.
 */
export async function requireAdminRole(
  request: NextRequest
): Promise<AdminGuardResult> {
  const db = resolveDatabase();
  if (!db) {
    return dbUnavailable();
  }

  // Phase 1: session required (Better Auth cookie or D1-validated bearer).
  let userId: string | null = null;
  try {
    const user = await getAuthenticatedUser(request, db);
    userId = user?.id ?? null;
  } catch {
    // Fail closed on any session-resolution error.
    userId = null;
  }

  if (!userId) {
    return unauthorized();
  }

  // Phase 2: admin role check. Fail closed on lookup errors.
  try {
    const profile = await db
      .prepare('SELECT role, email FROM profiles WHERE id = ?')
      .bind(userId)
      .first<{ role: string | null; email: string | null }>();

    const role = (profile?.role ?? '').trim().toLowerCase();
    if (!profile || !ADMIN_ROLES.has(role)) {
      return forbidden();
    }

    return {
      authorized: true,
      admin: {
        userId,
        role: profile.role ?? '',
        email: profile.email ?? '',
      },
    };
  } catch {
    return unauthorized();
  }
}