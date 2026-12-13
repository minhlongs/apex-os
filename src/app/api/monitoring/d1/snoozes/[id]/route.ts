/**
 * Delete a specific snooze
 * DELETE /api/monitoring/d1/snoozes/[id]
 */

import { NextRequest, NextResponse } from 'next/server';
import { deleteSnooze } from '@/lib/monitoring/d1-monitor';
import { error as logError } from '@/lib/logger';
import { verifyMonitoringAccess } from '@/lib/auth/monitoring-auth';

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    // SECURITY (audit 261213): admin session or CRON_SECRET required.
    const auth = await verifyMonitoringAccess(request);
    if (!auth.authorized) return auth.response;

    const { id: snoozeId } = await context.params;

    // @ts-ignore
    const db = typeof DB !== 'undefined' ? DB : null;

    if (!db) {
      return NextResponse.json(
        { success: false, error: 'Database not configured' },
        { status: 503 }
      );
    }

    const deleted = await deleteSnooze(db, snoozeId);

    if (!deleted) {
      return NextResponse.json(
        { success: false, error: 'Snooze not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: { deleted: true, snoozeId },
    });
  } catch (error) {
    logError('Delete snooze error:', error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
