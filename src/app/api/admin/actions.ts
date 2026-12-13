/**
 * Admin API Actions
 * Shared utilities for admin API routes
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDB } from '@/lib/db';
import { requireAdminRole } from '@/lib/auth-guard';

// Helper to get DB connection for API routes (with query monitoring)
export { getDB };

/**
 * Verify admin user from request session.
 *
 * SECURITY (audit 261213-wave2): thin adapter over the canonical
 * `requireAdminRole` guard in src/lib/auth-guard.ts. The previous
 * next/headers-only implementation could not resolve bearer-token
 * sessions and silently returned null for every admin-role variant
 * outside the literal 'admin'; the canonical guard resolves Better Auth
 * cookie sessions AND D1-validated bearer tokens, and accepts the same
 * ADMIN_ROLES set as the monitoring/payout guards.
 *
 * Returns the admin context on success, or null when the caller is not an
 * authorized admin (routes convert null into their own 401/403 response).
 */
export async function requireAdmin(request: NextRequest): Promise<{ userId: string; role: string; email: string } | null> {
  const result = await requireAdminRole(request);
  if (!result.authorized) {
    return null;
  }
  return {
    userId: result.admin.userId,
    role: result.admin.role,
    email: result.admin.email,
  };
}

/**
 * API Response helpers
 */
export function successResponse<T>(data: T, status: number = 200) {
  return NextResponse.json({ success: true, data }, { status });
}

export function errorResponse(message: string, status: number = 500) {
  return NextResponse.json({ success: false, error: message }, { status });
}
