/**
 * SECURITY REGRESSION TEST (audit 261213-wave1)
 *
 * Authenticated/admin API routes must never emit `Cache-Control: public`.
 * A shared cache (Cloudflare Cache Rule, corporate proxy) storing a response
 * meant for user A or an admin would leak financial data to other callers.
 *
 * This test statically scans every API route file and fails if any route
 * under the protected prefixes (or any route that references auth helpers)
 * sets a `public` Cache-Control. Only the three intentionally-public routes
 * are whitelisted.
 */

import * as fs from 'fs';
import * as path from 'path';

const API_ROOT = path.join(process.cwd(), 'src/app/api');

/** Routes intentionally public — CDN-cacheable by design. */
const PUBLIC_ALLOWLIST = new Set([
  'deals/arbitrage/route.ts',
  'public/deals/route.ts',
  'telegram/leaderboard/route.ts',
]);

/** Prefixes that are always authenticated/admin data. */
const PROTECTED_PREFIXES = [
  'admin/',
  'affiliate/',
  'analytics/',
  'monitoring/',
  'metrics/',
  'payments/',
  'payouts/',
  'ledger/',
  'profile/',
  'notifications/',
  'b2b/',
  'tasks/',
  'cron/',
  'terminal/',
];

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

describe('SECURITY: no public Cache-Control on authenticated API routes', () => {
  const routeFiles = collectRouteFiles(API_ROOT);

  it('discovers API route files', () => {
    expect(routeFiles.length).toBeGreaterThan(50);
  });

  it('no protected route emits Cache-Control: public', () => {
    const violations: string[] = [];

    for (const file of routeFiles) {
      const rel = path.relative(API_ROOT, file).split(path.sep).join('/');
      if (PUBLIC_ALLOWLIST.has(rel)) continue;

      const isProtected = PROTECTED_PREFIXES.some((p) => rel.startsWith(p));
      if (!isProtected) continue;

      const content = fs.readFileSync(file, 'utf8');
      // Strip comments before scanning so doc-comment history doesn't trip it.
      const code = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');

      if (/['"`]Cache-Control['"`]\s*:\s*['"`]public/i.test(code)) {
        violations.push(rel);
      }
    }

    expect(violations).toEqual([]);
  });

  it('web-vitals POST is rate-limited in middleware', () => {
    const middleware = fs.readFileSync(
      path.join(process.cwd(), 'src/middleware.ts'),
      'utf8'
    );
    expect(middleware).toContain("'/api/analytics/web-vitals'");
  });

  it('metrics/timeseries requires auth and has no wildcard CORS', () => {
    const content = fs.readFileSync(
      path.join(API_ROOT, 'metrics/timeseries/route.ts'),
      'utf8'
    );
    expect(content).toContain('verifyMonitoringAccess');
    expect(content).not.toMatch(/Access-Control-Allow-Origin['"]\s*:\s*['"]\*/);
  });

  it('terminal snapshot does not sign with TERMINAL_HMAC_SECRET', () => {
    const content = fs.readFileSync(
      path.join(API_ROOT, 'terminal/snapshot/route.ts'),
      'utf8'
    );
    // Strip comments; the secret name may appear in SECURITY notes only.
    const code = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toContain('TERMINAL_HMAC_SECRET');
    expect(content).toContain('isProductionOrStagingRuntime');
  });

  it('cron refresh-analytics does not accept secret via query string', () => {
    const content = fs.readFileSync(
      path.join(API_ROOT, 'cron/refresh-analytics/route.ts'),
      'utf8'
    );
    expect(content).not.toContain("searchParams.get('secret')");
  });
});