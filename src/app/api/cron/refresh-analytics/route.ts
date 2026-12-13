/**
 * Analytics Refresh Cron
 * POST /api/cron/refresh-analytics
 * Auth: secret token (ANALYTICS_REFRESH_SECRET)
 * Refreshes all materialized analytics views
 */

import { NextRequest, NextResponse } from 'next/server';
import { error as logError, info as logInfo, warn as logWarn } from '@/lib/logger';
import { refreshAnalyticsViews } from '@/lib/analytics/refresh';

/** Constant-time string compare (audit 261213-wave1). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request: NextRequest): boolean {
  // SECURITY (audit 261213-wave1): header-only auth with constant-time
  // compare. The previous `?secret=` query fallback leaked the secret via
  // access logs/URL history, and `===` was not timing-safe.
  const secret = request.headers.get('x-refresh-secret');
  const expected = process.env.ANALYTICS_REFRESH_SECRET;
  if (!expected || !secret) return false;
  return safeEqual(secret, expected);
}

interface RefreshResponse {
  success: boolean;
  started_at: string;
  completed_at: string;
  duration_ms: number;
  views_refreshed: number;
  error?: string;
}

export const POST = async (_request: NextRequest): Promise<Response> => {
  const startedAt = new Date();
  const startedIso = startedAt.toISOString();

  if (!isAuthorized(_request)) {
    logWarn('[Analytics:Cron] Unauthorized refresh attempt');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // @ts-ignore — runtime global DB binding
    const DB = (globalThis as unknown as { DB: Parameters<typeof refreshAnalyticsViews>[0] }).DB;
    if (!DB) {
      return NextResponse.json({ error: 'Database not available' }, { status: 503 });
    }

    logInfo('[Analytics:Cron] Refresh started');
    await refreshAnalyticsViews(DB);
    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();

    const response: RefreshResponse = {
      success: true,
      started_at: startedIso,
      completed_at: completedAt.toISOString(),
      duration_ms: durationMs,
      views_refreshed: 5,
    };

    logInfo(`[Analytics:Cron] Refresh complete in ${durationMs}ms`);
    return NextResponse.json(response);
  } catch (error) {
    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();

    logError('[Analytics:Cron] Refresh failed:', error);
    const response: RefreshResponse = {
      success: false,
      started_at: startedIso,
      completed_at: completedAt.toISOString(),
      duration_ms: durationMs,
      views_refreshed: 0,
      error: String(error),
    };
    return NextResponse.json(response, { status: 500 });
  }
};
