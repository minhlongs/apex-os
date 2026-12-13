import { NextRequest, NextResponse } from 'next/server';
import { requireAdminRole } from '@/lib/auth-guard';
import { testStellarConnection } from '@/lib/admin/stellar-actions';
import { error as logError } from '@/lib/logger';

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

export async function POST(request: NextRequest) {
  const admin = await requireAdminRole(request);
  if (!admin.authorized) {
    return admin.response;
  }

  try {
    const result = await testStellarConnection(request);
    return NextResponse.json(result, { headers: PRIVATE_NO_STORE });
  } catch (error) {
    logError('Stellar test connection error:', error);
    return NextResponse.json(
      { success: false, error: 'Khong the kiem tra ket noi Stellar' },
      { status: 500 }
    );
  }
}