import { NextRequest, NextResponse } from 'next/server';
import { getDB, D1Database } from '@/lib/db';
import { error as logError } from '@/lib/logger';
import { getAuthenticatedUser } from '@/lib/auth/session-helper';

interface PaymentStatusRow {
  status: string;
  plan: string;
  amount: number;
  currency: string;
  txn_id: string | null;
  confirmed_at: string | null;
  created_at: string;
  user_id: string | null;
}

function mapStatus(s: string): string {
  return s;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const paymentId = request.nextUrl.searchParams.get('id');
  if (!paymentId) {
    return NextResponse.json({ success: false, error: 'Missing id' }, { status: 400 });
  }

  // SECURITY (audit 261213): this endpoint previously returned any payment's
  // status/amount/txn_id to anonymous callers given a payment id. Require an
  // authenticated session and restrict results to the owner or an admin.
  let db: D1Database;
  try {
    db = getDB();
  } catch (err) {
    logError('[payments/status] Failed to initialize DB:', err);
    return NextResponse.json({ error: 'Database not configured' }, { status: 503 });
  }

  let user: { id: string; email?: string } | null = null;
  try {
    user = await getAuthenticatedUser(request, db);
  } catch {
    user = null;
  }
  if (!user || !user.id) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const row = await db
      .prepare('SELECT status, plan, amount, currency, txn_id, confirmed_at, created_at, user_id FROM payments WHERE payment_id = ? LIMIT 1')
      .bind(paymentId)
      .first<PaymentStatusRow>();

    if (!row) {
      return NextResponse.json({ success: false, error: 'Payment not found' }, { status: 404 });
    }

    // Ownership check: owner or admin only.
    let isAdmin = false;
    try {
      const profile = await db
        .prepare('SELECT role FROM profiles WHERE id = ?')
        .bind(user!.id)
        .first<{ role: string | null }>();
      const role = (profile?.role || '').toLowerCase().trim();
      isAdmin = role === 'admin' || role === 'superadmin' || role === 'super_admin';
    } catch {
      isAdmin = false;
    }

    if (!isAdmin && row.user_id && row.user_id !== user!.id) {
      return NextResponse.json({ success: false, error: 'Payment not found' }, { status: 404 });
    }
    if (!isAdmin && !row.user_id) {
      // Legacy rows without an owner: only admins may view.
      return NextResponse.json({ success: false, error: 'Payment not found' }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      status: mapStatus(row.status),
      txnId: row.txn_id,
      amount: row.amount,
      currency: row.currency,
      confirmedAt: row.confirmed_at,
      createdAt: row.created_at,
    });
  } catch (err) {
    logError('[payments/status] Error querying payment status:', err);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
