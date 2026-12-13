import { error as logError, warn as logWarn, info as logInfo } from '@/lib/logger';
/**
 * Replay Protection for Webhooks
 * Uses Cloudflare KV to track processed webhook events with 24h TTL
 *
 * This module provides idempotency handling to prevent duplicate webhook processing
 * from retries or malicious replay attacks.
 */

import type { D1Database } from '@/lib/db';

// 24 hours in seconds
export const REPLAY_PROTECTION_TTL = 24 * 60 * 60;

/**
 * KV namespace interface (Cloudflare Workers)
 */
export interface ReplayProtectionKV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  add?(key: string, value: string, options?: { expirationTtl?: number }): Promise<boolean>;
  delete?(key: string): Promise<boolean | void>;
}

/**
 * Get KV namespace from global Cloudflare bindings
 */
export function getReplayProtectionKV(): ReplayProtectionKV | null {
  // @ts-ignore - Cloudflare KV binding from wrangler.toml
  const kv = globalThis.KV;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return null;
  }
  return kv as ReplayProtectionKV;
}

/**
 * Build the KV key for a webhook event
 * Format: webhook:replay:{exchange}:{symbol}:{orderId}
 */
export function buildReplayKey(
  exchange: string,
  orderId: string,
  symbol: string
): string {
  return `webhook:replay:${exchange}:${symbol}:${orderId}`;
}

/**
 * Check if a webhook has already been processed
 *
 * @param exchange - Exchange name (binance, bybit, etc.)
 * @param orderId - Exchange order ID
 * @param symbol - Trading symbol
 * @returns true if this webhook was already processed, false otherwise
 *
 * @note Fail-open: returns false if KV is unavailable or on errors
 */
export async function isWebhookReplay(
  exchange: string,
  orderId: string,
  symbol: string
): Promise<boolean> {
  const kv = getReplayProtectionKV();
  if (!kv) {
    logWarn('[ReplayProtection] KV not available, skipping replay check');
    return false; // Fail open - allow if KV unavailable
  }

  const key = buildReplayKey(exchange, orderId, symbol);

  try {
    const existing = await kv.get(key);
    return existing === 'processed';
  } catch (error) {
    logError('[ReplayProtection] Error checking replay:', error);
    return false; // Fail open on errors
  }
}

/**
 * Mark a webhook as processed
 *
 * Stores a flag in KV with 24h TTL. Uses atomic add operation to avoid
 * race conditions when the same webhook is received concurrently.
 *
 * @param exchange - Exchange name (binance, bybit, etc.)
 * @param orderId - Exchange order ID
 * @param symbol - Trading symbol
 *
 * @note This function is idempotent - multiple calls are safe
 */
export async function markWebhookProcessed(
  exchange: string,
  orderId: string,
  symbol: string
): Promise<void> {
  const kv = getReplayProtectionKV();
  if (!kv) {
    logWarn('[ReplayProtection] KV not available, cannot mark webhook as processed');
    return;
  }

  const key = buildReplayKey(exchange, orderId, symbol);

  try {
    if (typeof kv.add === 'function') {
      const added = await kv.add(key, 'processed', { expirationTtl: REPLAY_PROTECTION_TTL });
      if (added) {
        logInfo(`[ReplayProtection] Marked webhook as processed: ${exchange} ${symbol} ${orderId}`);
      } else {
        logWarn(`[ReplayProtection] Key already exists during mark (race): ${exchange} ${symbol} ${orderId}`);
      }
      return;
    }

    await kv.put(key, 'processed', { expirationTtl: REPLAY_PROTECTION_TTL });
    logInfo(`[ReplayProtection] Marked webhook as processed: ${exchange} ${symbol} ${orderId}`);
  } catch (error) {
    logError('[ReplayProtection] Error marking webhook as processed:', error);
  }
}

/**
 * Check and mark in one atomic operation
 * Returns true if this was the first time processing (not a replay)
 */
export async function checkAndMarkWebhook(
  exchange: string,
  orderId: string,
  symbol: string
): Promise<boolean> {
  const kv = getReplayProtectionKV();
  if (!kv) {
    logWarn('[ReplayProtection] KV not available, skipping replay check');
    return true; // Fail open - allow if KV unavailable
  }

  const key = buildReplayKey(exchange, orderId, symbol);

  try {
    if (typeof kv.add === 'function') {
      const added = await kv.add(key, 'processed', { expirationTtl: REPLAY_PROTECTION_TTL });
      if (added) {
        logInfo(`[ReplayProtection] First processing: ${exchange} ${symbol} ${orderId}`);
        return true;
      } else {
        logWarn(`[ReplayProtection] Replay detected: ${exchange} ${symbol} ${orderId}`);
        return false;
      }
    }

    const existing = await kv.get(key);
    if (existing) {
      logWarn(`[ReplayProtection] Replay detected: ${exchange} ${symbol} ${orderId}`);
      return false;
    }
    await kv.put(key, 'processed', { expirationTtl: REPLAY_PROTECTION_TTL });
    logInfo(`[ReplayProtection] First processing: ${exchange} ${symbol} ${orderId}`);
    return true;
  } catch (error) {
    logError('[ReplayProtection] Error in check-and-mark:', error);
    return true; // Fail open on errors
  }
}

/**
 * ---------------------------------------------------------------------------
 * D1-backed durable nonce store (audit 261213-wave2)
 * ---------------------------------------------------------------------------
 *
 * Decision record: KV (`globalThis.KV`) is best-effort on this deployment.
 * The binding exists in wrangler.jsonc, but KV reads can fail open, and
 * local/dev runtimes may not have the binding at all -- the previous
 * `isWebhookReplay` check degraded to "allow everything" when KV was
 * unreachable. D1 is the strongest durable store reachable from every
 * exchange webhook request path (the routes already hard-require the DB
 * binding), so replay claims are made here with `INSERT OR IGNORE` against a
 * PRIMARY KEY: atomic across Workers isolates, durable across restarts, and
 * fail-closed (a claim that cannot be proven is treated as a replay).
 *
 * Limits:
 * - Claims are never expired; `webhook_replay_nonces` grows with traffic and
 *   needs a periodic purge (rows older than REPLAY_PROTECTION_TTL) to stay
 *   small. Until a purge job exists, this is documented debt, not a leak of
 *   correctness.
 * - A claim consumed for an event that is later skipped (no matching deal)
 *   is not retried; exchange deliveries that receive HTTP 200 are not
 *   re-sent by the provider, so this matches provider semantics.
 */

export const WEBHOOK_NONCE_TABLE = 'webhook_replay_nonces';

const nonceSchemaInitPromises = new WeakMap<object, Promise<void>>();

export async function ensureWebhookNonceSchema(db: D1Database): Promise<void> {
  const existingInit = nonceSchemaInitPromises.get(db);
  if (existingInit) {
    await existingInit;
    return;
  }

  const initTask = (async () => {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${WEBHOOK_NONCE_TABLE} (
          source TEXT NOT NULL,
          nonce_key TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (source, nonce_key)
        )`
      )
      .bind()
      .run();
  })();

  nonceSchemaInitPromises.set(db, initTask);
  try {
    await initTask;
  } catch (err) {
    nonceSchemaInitPromises.delete(db);
    throw err;
  }
}

/**
 * Atomically claim a webhook nonce in D1.
 *
 * @returns true if this is the first claim (process the event),
 *          false if the nonce was already claimed (replay) or the claim
 *          could not be proven durable (fail-closed).
 */
export async function claimWebhookNonce(
  db: D1Database,
  source: string,
  nonceKey: string
): Promise<boolean> {
  if (!db || !source || !nonceKey) {
    return false;
  }

  try {
    await ensureWebhookNonceSchema(db);
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO ${WEBHOOK_NONCE_TABLE} (source, nonce_key) VALUES (?, ?)`
      )
      .bind(source, nonceKey)
      .run();

    const changes = result?.meta?.changes;
    if (changes === 1) {
      return true;
    }
    if (changes === 0) {
      logWarn(`[ReplayProtection] Durable replay detected: ${source} ${nonceKey}`);
    } else {
      // A D1 result without an explicit changes count cannot prove the claim
      // was recorded; treat it as a replay rather than risk double-processing.
      logError(
        `[ReplayProtection] D1 nonce claim returned no changes count (fail-closed): ${source} ${nonceKey}`
      );
    }
    return false;
  } catch (error) {
    logError('[ReplayProtection] D1 nonce claim failed (fail-closed):', error);
    return false;
  }
}

/**
 * Release a previously claimed nonce (best-effort).
 *
 * Used when processing fails after the claim so the exchange's retry can
 * reprocess the event instead of being permanently rejected as a replay.
 */
export async function releaseWebhookNonce(
  db: D1Database,
  source: string,
  nonceKey: string
): Promise<void> {
  if (!db || !source || !nonceKey) {
    return;
  }
  try {
    await db
      .prepare(
        `DELETE FROM ${WEBHOOK_NONCE_TABLE} WHERE source = ? AND nonce_key = ?`
      )
      .bind(source, nonceKey)
      .run();
  } catch (error) {
    logError('[ReplayProtection] D1 nonce release failed:', error);
  }
}

/**
 * Check and record a nonce to prevent replay attacks
 *
 * Checks if the nonce has already been seen using standard Cloudflare KV methods.
 * If unseen, records it with the specified TTL.
 *
 * @param nonce - Unique request nonce
 * @param timestamp - Request timestamp (optional epoch ms or seconds)
 * @param ttlSeconds - TTL for replay protection (defaults to REPLAY_PROTECTION_TTL)
 * @returns true if nonce is valid and recorded (first time), false if duplicate, invalid, or KV unavailable
 */
export async function checkAndRecordNonce(
  nonce: string,
  timestamp?: number,
  ttlSeconds: number = REPLAY_PROTECTION_TTL
): Promise<boolean> {
  if (!nonce) {
    return false;
  }

  const kv = getReplayProtectionKV();
  if (!kv) {
    logWarn('[ReplayProtection] KV not available, rejecting nonce check to prevent replay attacks');
    return false; // Does NOT fail open
  }

  const key = `replay:${nonce}`;

  try {
    const existing = await kv.get(key);
    if (existing) {
      logWarn(`[ReplayProtection] Nonce replay detected: ${nonce}`);
      return false;
    }
    await kv.put(key, '1', { expirationTtl: ttlSeconds });
    logInfo(`[ReplayProtection] Recorded nonce: ${nonce}`);
    return true;
  } catch (error) {
    logError('[ReplayProtection] Error in checkAndRecordNonce:', error);
    return false; // Does NOT fail open on error
  }
}
