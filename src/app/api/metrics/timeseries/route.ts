/**
 * Time-Series Metrics API
 * Provides aggregated time-series data for charts and dashboards
 *
 * Endpoint: GET /api/metrics/timeseries
 * Query params:
 *   - start: ISO date (required)
 *   - end: ISO date (required)
 *   - interval: 'hour' | 'day' | 'week' | 'month' (required)
 *   - metric: 'conversions' | 'revenue' | 'clicks' | 'earnings' | 'payouts' | 'conversion_rate' | 'unique_affiliates' (optional, default: conversions)
 *   - dealId: string (optional)
 *   - affiliateId: string (optional)
 *   - status: 'pending' | 'approved' | 'rejected' | 'refunded' (optional)
 *
 * Response: TimeSeriesResponse with labels, values, and data points
 */

import { NextRequest, NextResponse } from 'next/server';
import { getTimeSeriesData, validateTimeSeriesParams } from '@/lib/metrics/time-series';
import type { TimeSeriesQueryParams } from '@/types/metrics';
import { error as logError } from '@/lib/logger';
import { verifyMonitoringAccess } from '@/lib/auth/monitoring-auth';

// ============================================================================
// GET Handler
// ============================================================================

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    // SECURITY (audit 261213-wave1): this route exposes per-affiliate revenue,
    // payouts, earnings and conversion metrics. It was fully anonymous with
    // CORS `*`. Require admin session or CRON_SECRET (same guard as
    // /api/monitoring/*).
    const auth = await verifyMonitoringAccess(request);
    if (!auth.authorized) return auth.response;

    // @ts-ignore - D1 binding from wrangler.toml
    const db = typeof DB !== 'undefined' ? DB : null;

    if (!db) {
      return NextResponse.json(
        { success: false, error: 'Database not configured' },
        { status: 503 }
      );
    }

    const url = new URL(request.url);
    const searchParams = url.searchParams;

    // Build query params from request
    const params: TimeSeriesQueryParams = {
      start: searchParams.get('start') || '',
      end: searchParams.get('end') || '',
      interval: (searchParams.get('interval') as TimeSeriesQueryParams['interval']) || 'day',
      metric: (searchParams.get('metric') as TimeSeriesQueryParams['metric']) || 'conversions',
      dealId: searchParams.get('dealId') || undefined,
      affiliateId: searchParams.get('affiliateId') || undefined,
      status: (searchParams.get('status') as TimeSeriesQueryParams['status']) || undefined,
    };

    // Validate parameters
    const validationErrors = validateTimeSeriesParams(params);
    if (validationErrors.length > 0) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: validationErrors },
        { status: 400 }
      );
    }

    // Get time-series data
    const data = await getTimeSeriesData(db, params);

    return NextResponse.json(
      {
        success: true,
        ...data,
      },
      {
        // SECURITY (audit 261213-wave1): authed financial metrics must never
        // be CDN-cacheable.
        headers: { 'Cache-Control': 'private, no-store' },
      }
    );
  } catch (error) {
    logError('Time-series metrics API error:', error);

    const message = error instanceof Error ? error.message : 'Unknown error';
    const status = message.includes('date') || message.includes('range') ? 400 : 500;

    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

// ============================================================================
// OPTIONS Handler (for CORS preflight)
// ============================================================================

export async function OPTIONS(): Promise<NextResponse> {
  // SECURITY (audit 261213-wave1): removed `Access-Control-Allow-Origin: *`.
  // This endpoint returns authenticated financial metrics; it must not be
  // callable cross-origin. Same-origin requests do not need CORS at all.
  return NextResponse.json(
    { success: true, message: 'Time-series metrics API' },
    {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
      },
    }
  );
}
