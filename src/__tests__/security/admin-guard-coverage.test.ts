/**
 * SECURITY REGRESSION TEST (audit 261213-wave2)
 *
 * Every API route under src/app/api/admin/ must enforce authentication
 * through one of the canonical guards (or an explicit, reviewed
 * allowlist with a documented reason). This test statically scans every
 * route file and fails when a route references no auth helper at all.
 *
 * Canonical guards (src/lib/auth-guard.ts and friends):
 *  - requireAdminRole          — session + ADMIN_ROLES (canonical)
 *  - verifyMonitoringAccess    — admin session OR CRON_SECRET (monitoring)
 *  - verifyAdminPayoutAccess   — admin session + payout-specific checks
 *  - requireAdminWithPasskeyStepUp — admin + WebAuthn step-up
 *  - requireAdmin / withAuth / getAuthenticatedUser — legacy wrappers that
 *    delegate to the canonical session resolution
 *
 * The allowlist below is the reviewed set of routes that authenticate
 * through a different mechanism (each must carry a reason).
 */

import * as fs from 'fs';
import * as path from 'path';

const ADMIN_ROOT = path.join(process.cwd(), 'src/app/api/admin');

/** Auth helper identifiers that prove a route enforces authentication. */
const AUTH_HELPERS = [
  'requireAdminRole',
  'verifyMonitoringAccess',
  'verifyAdminPayoutAccess',
  'requireAdminWithPasskeyStepUp',
  'requireAdmin',
  'withAuth',
  'getAuthenticatedUser',
  'verifyAdminSession',
  'createAuth',
];

/**
 * Reviewed exceptions: routes that authenticate via a mechanism not matched
 * by AUTH_HELPERS, or that are intentionally unauthenticated (public data).
 * Each entry MUST carry a reason; adding a new entry requires review.
 */
const ALLOWLIST: Record<string, string> = {};

function collectRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRouteFiles(full));
    } else if (entry.name === 'route.ts') {
      out.push(full);
    }
  }
  return out;
}

describe('SECURITY: every admin API route enforces auth', () => {
  const routeFiles = collectRouteFiles(ADMIN_ROOT);

  it('discovers admin API route files', () => {
    expect(routeFiles.length).toBeGreaterThan(20);
  });

  it('no admin route lacks an auth helper reference', () => {
    const unguarded: string[] = [];

    for (const file of routeFiles) {
      const rel = path.relative(ADMIN_ROOT, file).split(path.sep).join('/');
      if (rel in ALLOWLIST) {
        continue;
      }

      const source = fs.readFileSync(file, 'utf8');
      const hasAuth = AUTH_HELPERS.some((helper) => source.includes(helper));
      if (!hasAuth) {
        unguarded.push(rel);
      }
    }

    expect(unguarded).toEqual([]);
  });

  it('allowlist entries still exist and keep their reasons', () => {
    for (const [rel, reason] of Object.entries(ALLOWLIST)) {
      expect(fs.existsSync(path.join(ADMIN_ROOT, rel))).toBe(true);
      expect(reason.length).toBeGreaterThan(10);
    }
  });
});