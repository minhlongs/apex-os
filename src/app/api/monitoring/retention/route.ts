/**
 * Alert Retention Cleanup Cron Endpoint
 *
 * Scheduled cleanup of old resolved alerts based on 90-day retention policy.
 * Run daily via cron: 0 2 * * * (2 AM daily)
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAlertStorage } from '@/lib/alerts';
import { runRetentionCleanup } from '@/lib/alerts/retention-service';
import { error as logError } from '@/lib/logger';
import { verifyMonitoringAccess } from '@/lib/auth/monitoring-auth';

export async function GET(request: NextRequest): Promise<NextResponse> {
  // SECURITY (audit 261213): fail closed. The previous check
  // `if (cronSecret && ...)` left the route fully open when CRON_SECRET was
  // unset, allowing anonymous destructive retention cleanup.
  const auth = await verifyMonitoringAccess(request);
  if (!auth.authorized) return auth.response;

  try {
    // @ts-ignore - D1 binding
    const db = typeof DB !== 'undefined' ? DB : null;
    if (!db) {
      return NextResponse.json(
        { success: false, error: 'Database not configured' },
        { status: 503 }
      );
    }

    const result = await runRetentionCleanup(db, {
      dryRun: false,
      retentionDays: 90,
      cleanupExpiredSnoozes: true,
    });

    return NextResponse.json({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logError('Retention cleanup failed:', error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
