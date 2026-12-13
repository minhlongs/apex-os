/**
 * Dispatcher API - Monitor the notification dispatcher
 *
 * Endpoint:
 * - GET /api/monitoring/dispatcher - Get dispatcher stats
 *
 * SECURITY (audit 261213-wave2): migrated onto the canonical monitoring
 * guard `verifyMonitoringAccess` (admin session OR CRON_SECRET bearer,
 * constant-time, unset secret = closed). The previous inline `withAuth`
 * checks returned a bare 401 for both unauthenticated and non-admin
 * callers and leaked no cache headers; the canonical guard returns
 * consistent 401/403 shapes. The dead-letters / retry / cleanup handlers
 * that lived here were never exported (unroutable dead code) and were
 * removed; the dispatcher library still owns the dead-letter queue.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDispatcher } from '@/lib/monitoring/dispatcher';
import { verifyMonitoringAccess } from '@/lib/auth/monitoring-auth';
import { error as logError } from '@/lib/logger';

/**
 * GET /api/monitoring/dispatcher
 * Returns dispatcher statistics
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await verifyMonitoringAccess(request);
    if (!auth.authorized) {
      return auth.response;
    }

    const dispatcher = getDispatcher();
    const stats = dispatcher.getStats();
    const config = dispatcher.getConfig();

    return NextResponse.json(
      {
        success: true,
        data: {
          stats,
          config,
          isProcessing: dispatcher.isCurrentlyProcessing(),
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    logError('[Dispatcher API] Error getting stats:', error);
    return NextResponse.json(
      { error: 'Failed to get dispatcher stats' },
      { status: 500 }
    );
  }
}