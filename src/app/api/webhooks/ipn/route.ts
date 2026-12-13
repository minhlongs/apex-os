/**
 * POST /api/webhooks/ipn
 * NOWPayments Instant Payment Notification (IPN) Webhook Handler.
 *
 * Milestone M3:
 * - F3: Cryptographic HMAC-SHA512 signature verification with canonical key sorting and constant-time equality
 * - F4: Idempotent processing with duplicate callback deduplication
 * - F5: User profile tier upgrade & audit logging in `tier_activations`
 * - F6: Payment confirmation receipt notification enqueue in `email_queue`
 *
 * Idempotency (audit 261213-wave2):
 * ---------------------------------
 * The previous implementation guarded concurrent duplicate IPNs with an
 * in-memory Map lock. That is useless across Cloudflare Workers isolates:
 * two concurrent NOWPayments retries landing on different isolates both
 * passed the check and both ran the tier-activation batch. Idempotency is
 * now durable: the confirmed-payment path claims the payment with an atomic
 * conditional UPDATE (status 'confirmed' is written exactly once, and only
 * that request proceeds to tier activation). A replay whose claim loses
 * returns 200 deduped without touching profiles, tier_activations, or
 * email_queue.
 *
 * Timestamp freshness:
 * --------------------
 * The NOWPayments IPN payload carries no signed timestamp field, so a
 * freshness window cannot be verified without weakening the signature
 * contract. Freshness is enforced indirectly: the signature must verify
 * against the live secret, and the durable single-claim above makes a
 * captured-and-replayed IPN a no-op after its first legitimate delivery.
 *
 * Env: NOWPAYMENTS_IPN_SECRET (or NOWPAYMENTS_API_KEY fallback)
 */


import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { error as logError, warn as logWarn, info as logInfo } from '@/lib/logger';
import { resolveDatabase } from '@/lib/auth/session-helper';
import {
  IpnEventSchema,
  normalizeTier,
  sortObjectKeys,
  verifyIpnSignature,
} from '@/lib/billing/ipn-signature';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const rawBody = await request.text();

  // 1. Signature Header Check
  const rawSigHeader =
    request.headers.get('x-nowpayments-sig') ||
    request.headers.get('x-nowpayments-signature');

  if (!rawSigHeader || !rawSigHeader.trim()) {
    logWarn('[IPN] Missing signature header');
    return NextResponse.json({ error: 'Missing signature header' }, { status: 401 });
  }

  // 2. Secret Resolution — fail closed when no webhook secret is configured
  const ipnSecret = (
    process.env.NOWPAYMENTS_IPN_SECRET ||
    process.env.NOWPAYMENTS_API_KEY ||
    ''
  ).trim();

  if (!ipnSecret) {
    logError('[IPN] IPN webhook secret not configured');
    return NextResponse.json(
      { error: 'IPN webhook secret not configured' },
      { status: 503 }
    );
  }

  // 3. Cryptographic HMAC-SHA512 verification (F3)
  const sigCheck = verifyIpnSignature(rawBody, rawSigHeader, ipnSecret);
  if (!sigCheck.valid) {
    logWarn(`[IPN] Signature verification failed: ${sigCheck.error}`);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  // 4. Validate and parse payload
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ received: true, skipped: true, reason: 'invalid_json' }, { status: 200 });
  }

  const parseResult = IpnEventSchema.safeParse(rawJson);
  if (!parseResult.success) {
    return NextResponse.json({ received: true, skipped: true, reason: 'schema_invalid' }, { status: 200 });
  }

  const payload = parseResult.data;
  const paymentId = String(payload.payment_id ?? '').trim();
  const paymentStatus = (payload.payment_status || '').toLowerCase().trim();

  if (!paymentId) {
    return NextResponse.json({ received: true, skipped: true, reason: 'missing_payment_id' }, { status: 200 });
  }

  // 5. Database Resolution
  const db = resolveDatabase();
  if (!db) {
    logError('[IPN] Database unavailable');
    return NextResponse.json({ error: 'Database unavailable' }, { status: 503 });
  }

  return await processWebhook(paymentId, payload, paymentStatus, rawBody, db);
}

async function processWebhook(
  paymentId: string,
  payload: z.infer<typeof IpnEventSchema>,
  paymentStatus: string,
  rawBody: string,
  db: NonNullable<ReturnType<typeof resolveDatabase>>
): Promise<NextResponse> {

  // 6. Query existing payment row for idempotency (F4)
  const existing = await db
    .prepare('SELECT id, status, user_id, plan, amount, currency, txn_id FROM payments WHERE payment_id = ? LIMIT 1')
    .bind(paymentId)
    .first<{
      id: string;
      status: string;
      user_id: string;
      plan?: string;
      amount?: number;
      currency?: string;
      txn_id?: string | null;
    }>();

  // Deduplication check: if payment is already confirmed, deduplicate
  // immediately — UNLESS the tier activation never completed.
  //
  // The wave-2 durable claim (step 8a) commits `status = 'confirmed'` BEFORE
  // the tier-activation batch runs. If that batch failed, the payment stays
  // 'confirmed' with no tier_activations row, and a naive dedup would strand
  // the customer: paid, confirmed, but never upgraded (audit 261213-wave2
  // review finding). A confirmed payment with a missing activation row is
  // therefore reprocessed here so the next IPN delivery (or manual retry)
  // completes the upgrade. The activation batch is idempotent by payment_id
  // (see step 8b), so a completed activation is never duplicated.
  //
  // Only confirmation deliveries can complete a missing activation. Non-
  // confirmation replays (failed/expired/waiting/confirming/partially_paid)
  // of an already-confirmed payment are always deduped — the conditional
  // UPDATE paths below can never demote a confirmed payment anyway.
  if (existing && existing.status === 'confirmed') {
    if (paymentStatus !== 'confirmed' && paymentStatus !== 'finished') {
      logInfo(
        `[IPN] Payment ${paymentId} already confirmed; non-confirmation replay (${paymentStatus}) deduped`
      );
      return NextResponse.json({ received: true, deduped: true }, { status: 200 });
    }
    const activationRow = await db
      .prepare('SELECT id FROM tier_activations WHERE payment_id = ? LIMIT 1')
      .bind(paymentId)
      .first<{ id: string }>();
    if (activationRow) {
      logInfo(`[IPN] Payment ${paymentId} already confirmed, returning deduped`);
      return NextResponse.json({ received: true, deduped: true }, { status: 200 });
    }
    logWarn(
      `[IPN] Payment ${paymentId} confirmed but tier activation missing — reprocessing to complete upgrade`
    );
  }

  // 7. Non-confirmed status processing
  if (paymentStatus === 'waiting' || paymentStatus === 'confirming' || paymentStatus === 'partially_paid') {
    logInfo(`[IPN] Payment ${paymentId} skipped for non-terminal status: ${paymentStatus}`);
    return NextResponse.json({ received: true, skipped: true, reason: paymentStatus }, { status: 200 });
  }

  if (paymentStatus === 'failed' || paymentStatus === 'expired') {
    if (existing) {
      // Conditional so a confirmed payment can never be demoted by a late
      // failed/expired IPN replay.
      await db.prepare(
        `UPDATE payments SET status = ?, updated_at = datetime('now') WHERE payment_id = ? AND status != 'confirmed'`
      ).bind(paymentStatus, paymentId).run();
    }
    logInfo(`[IPN] Payment ${paymentId} updated to ${paymentStatus}`);
    return NextResponse.json({ received: true, status: paymentStatus }, { status: 200 });
  }

  if (paymentStatus !== 'confirmed' && paymentStatus !== 'finished') {
    logWarn(`[IPN] Unhandled payment status: ${paymentStatus}`);
    return NextResponse.json({ received: true, skipped: true, reason: paymentStatus }, { status: 200 });
  }

  // 8. Confirmed / Finished Payment Lifecycle (F5 & F6)
  if (!existing) {
    logWarn(`[IPN] Confirmed webhook received for untracked payment_id: ${paymentId}`);
    return NextResponse.json({ received: true, skipped: true, reason: 'payment_not_found' }, { status: 200 });
  }

  const userId = existing.user_id;
  const newTier = normalizeTier(payload.plan || existing.plan);
  const txnId =
    payload.txn_id ??
    (payload.parent_payment_id ? String(payload.parent_payment_id) : null) ??
    (payload.purchase_id ? String(payload.purchase_id) : null) ??
    payload.payin_extra_id ??
    existing.txn_id ??
    null;

  let oldTier = 'BASIC';
  let userEmail = '';

  if (userId) {
    const profile = await db
      .prepare('SELECT id, email, tier, plan FROM profiles WHERE id = ? LIMIT 1')
      .bind(userId)
      .first<{ id: string; email: string; tier?: string; plan?: string }>();

    if (profile) {
      oldTier = profile.tier || profile.plan || 'BASIC';
      userEmail = profile.email || '';
    }
  }

  // Step 8a: Durable idempotency claim (audit 261213-wave2).
  // The conditional UPDATE flips the payment to 'confirmed' exactly once,
  // atomically across Workers isolates. Only the request that wins the claim
  // proceeds to tier activation.
  //
  // A losing claim is NOT automatically deduped: the claim commits before the
  // activation batch, so a concurrent/replayed delivery that loses the claim
  // must check whether the winner actually completed the tier activation. If
  // the activation row is missing (the winner's batch failed), this delivery
  // reprocesses to finish the upgrade instead of stranding a paid customer
  // (audit 261213-wave2 review finding). If the activation row exists, the
  // winner completed and this delivery is a true replay -> dedup.
  const claimResult = await db.prepare(
    `UPDATE payments SET status = 'confirmed', txn_id = ?, confirmed_at = datetime('now'), updated_at = datetime('now') WHERE payment_id = ? AND status != 'confirmed'`
  ).bind(txnId, paymentId).run();

  const claimed = claimResult?.meta?.changes === 1;
  if (!claimed) {
    const activationRow = await db
      .prepare('SELECT id FROM tier_activations WHERE payment_id = ? LIMIT 1')
      .bind(paymentId)
      .first<{ id: string }>();
    if (activationRow) {
      logInfo(`[IPN] Payment ${paymentId} confirmation claim lost (replay or concurrent delivery), returning deduped`);
      return NextResponse.json({ received: true, deduped: true }, { status: 200 });
    }
    logWarn(
      `[IPN] Payment ${paymentId} claim lost but tier activation missing — reprocessing to complete upgrade`
    );
  }

  // Step 8b: Tier activation batch (Profiles + audit trail). The payment row
  // is already committed by the claim above, so a failure here cannot
  // double-activate: a retry re-enters through the deduped path.
  //
  // The audit INSERT is idempotent per payment_id via
  // INSERT ... SELECT ... WHERE NOT EXISTS. This matters for the concurrent
  // burst case: several deliveries can lose the claim before the winner's
  // batch commits its activation row, so more than one request may reprocess
  // here. D1 batches are serialized transactions, so exactly one INSERT
  // passes the NOT EXISTS guard and the rest are no-ops (changes = 0). If the
  // batch throws, the payment stays 'confirmed' WITHOUT an activation row, so
  // the next delivery reprocesses via the checks above — the customer is
  // never stranded.
  const stmtProfile = db.prepare(
    `UPDATE profiles SET plan = ?, tier = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(newTier, newTier, userId);

  const stmtAudit = db.prepare(
    `INSERT INTO tier_activations (id, user_id, payment_id, old_tier, new_tier, activated_by, created_at)
     SELECT ?, ?, ?, ?, ?, 'ipn', datetime('now')
     WHERE NOT EXISTS (SELECT 1 FROM tier_activations WHERE payment_id = ?)`
  ).bind(crypto.randomUUID(), userId, paymentId, oldTier, newTier, paymentId);

  const batchResults = await db.batch([stmtProfile, stmtAudit]);
  // The idempotent INSERT reports changes=0 when a concurrent delivery
  // committed the activation row first (burst race). Exactly one response in
  // a burst carries `processed`; the rest report `deduped`, and only the
  // inserter proceeds to enqueue the receipt email.
  const activationInserted = batchResults?.[1]?.meta?.changes === 1;
  if (!activationInserted) {
    logInfo(
      `[IPN] Payment ${paymentId} tier activation already completed by a concurrent delivery, returning deduped`
    );
    return NextResponse.json({ received: true, deduped: true }, { status: 200 });
  }

  logInfo(`[IPN] Confirmed payment ${paymentId} for user ${userId}, tier=${newTier}`);

  // Step 8c: Enqueue Confirmation Notification Email (Priority 1)
  if (userId && userEmail && userEmail.trim()) {
    try {
      const emailId = crypto.randomUUID();
      const emailSubject = `ApexOS ${newTier} Plan Confirmation`;
      const emailHtml = `<div><h2>Payment Confirmed</h2><p>Your subscription to <strong>${newTier}</strong> plan has been activated.</p><p>Payment ID: ${paymentId}</p><p>Amount: ${existing.amount ?? 0} ${existing.currency ?? 'USDT'}</p></div>`;
      const emailText = `Payment Confirmed! Your subscription to ${newTier} plan has been activated. Payment ID: ${paymentId}. Amount: ${existing.amount ?? 0} ${existing.currency ?? 'USDT'}.`;
      const emailMetadata = JSON.stringify({
        dedupeKey: `payment-receipt-${paymentId}`,
        paymentId,
        plan: newTier,
        amount: existing.amount ?? 0,
        currency: existing.currency ?? 'USDT',
        txnId,
      });

      await db.prepare(
        `INSERT INTO email_queue (id, user_id, email, type, subject, html, text, priority, metadata, status, scheduled_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'), datetime('now'))`
      ).bind(
        emailId,
        userId,
        userEmail,
        'payment_confirmation',
        emailSubject,
        emailHtml,
        emailText,
        1,
        emailMetadata,
      ).run();
      logInfo(`[IPN] Receipt enqueued for ${userEmail} (Payment ${paymentId})`);
    } catch (err) {
      logWarn('[IPN] Failed to enqueue confirmation email:', err);
    }
  }

  return NextResponse.json({ received: true, processed: true }, { status: 200 });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ status: 'ok', endpoint: '/api/webhooks/ipn' });
}
