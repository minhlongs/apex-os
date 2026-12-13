/**
 * GET /api/admin/settings/stellar
 * Returns Stellar configuration and health status
 *
 * PUT /api/admin/settings/stellar
 * Updates Stellar configuration (network, horizon URL)
 * Note: Secret key is managed via environment variables only
 *
 * SECURITY (audit 261213-wave2): migrated onto the canonical
 * `requireAdminRole` guard (Better Auth cookie session OR D1-validated
 * bearer token; ADMIN_ROLES set). The previous inline next/headers-only
 * check returned a bare 403 for every non-literal-'admin' caller and
 * could not resolve bearer-token sessions.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getStellarSettings, updateStellarConfig } from '@/lib/admin/stellar-actions';
import { requireAdminRole } from '@/lib/auth-guard';
import { error as logError } from '@/lib/logger';

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

export async function GET(request: NextRequest) {
  try {
    const admin = await requireAdminRole(request);
    if (!admin.authorized) {
      return admin.response;
    }

    const { config, health } = await getStellarSettings(request);

    return NextResponse.json(
      { success: true, data: { config, health } },
      { headers: PRIVATE_NO_STORE }
    );
  } catch (error) {
    logError('Stellar settings GET error:', error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const admin = await requireAdminRole(request);
    if (!admin.authorized) {
      return admin.response;
    }

    const body = await request.json();
    const { network, horizonUrl } = body;

    const result = await updateStellarConfig(request, { network, horizonUrl });

    return NextResponse.json(result, { headers: PRIVATE_NO_STORE });
  } catch (error) {
    logError('Stellar settings PUT error:', error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}