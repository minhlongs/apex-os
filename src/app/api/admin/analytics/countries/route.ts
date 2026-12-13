import { NextRequest, NextResponse } from 'next/server';
import { error as logError } from '@/lib/logger';
import { requireAdminRole } from '@/lib/auth-guard';
import { getCountries } from '@/lib/analytics/cloudflare-analytics';
import { getGlobalCacheKey, getCached, setCache, isKVAvailable } from '@/lib/cache/kv-cache';

/**
 * API Route: GET /api/admin/analytics/countries
 * Fetches countries/regions breakdown
 *
 * Caching:
 * - Global KV cache with 60s TTL
 * - Cache-Control: private, no-store (SECURITY audit 261213-wave1: was public s-maxage; authed data must not be CDN-cacheable)
 *
 * Query parameters:
 * - timeRange: '24h' | '7d' | '30d' (default: '7d')
 * - limit: number (default: 15)
 */
export async function GET(request: NextRequest) {
const admin = await requireAdminRole(request);
if (!admin) {
return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

  const startTime = Date.now();
  const cacheAvailable = isKVAvailable();

  const { searchParams } = new URL(request.url);
  const timeRange = searchParams.get('timeRange') as '24h' | '7d' | '30d' || '7d';
  const limit = Math.min(parseInt(searchParams.get('limit') || '15', 10), 50);

  // Check cache first
  if (cacheAvailable) {
    const cacheKey = getGlobalCacheKey('analytics-countries', `timeRange:${timeRange}:limit:${limit}`);
    const cached = await getCached<{ success: boolean; data: any[] }>(cacheKey);
    if (cached) {
      const queryTime = Date.now() - startTime;
      return NextResponse.json(cached, {
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Cache': 'HIT',
          'X-Cache-Query-Time': String(queryTime),
          'Vary': 'Accept, Accept-Encoding',
        },
      });
    }
  }

  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  if (!apiToken || !accountId) {
    return NextResponse.json(
      { error: 'Cloudflare API credentials not configured' },
      { status: 500 }
    );
  }

  try {
    const countries = await getCountries(accountId, apiToken, timeRange, limit);

    const responseData = {
      success: true,
      data: countries,
    };

    const totalTime = Date.now() - startTime;

    // Cache the response
    if (cacheAvailable) {
      try {
        const cacheKey = getGlobalCacheKey('analytics-countries', `timeRange:${timeRange}:limit:${limit}`);
        await setCache(cacheKey, responseData, 60);
      } catch (cacheError) {
        logError('[AnalyticsCache] Cache store error:', cacheError);
      }
    }

    return NextResponse.json(responseData, {
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Cache': 'MISS',
        'X-Cache-Query-Time': String(totalTime),
        'X-Cache-TTL': '60',
        'Vary': 'Accept, Accept-Encoding',
      },
    });
  } catch (error) {
    logError('Analytics countries API error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: String(error) },
      { status: 500 }
    );
  }
}
