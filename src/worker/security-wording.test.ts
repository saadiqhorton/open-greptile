import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isSecurityFinding, securityOverviewReport } from './analytics.ts';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

beforeAll(() => { state.dataDir = mkdtempSync(join(tmpdir(), 'og-security-wording-')); });
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('security findings reviews tag as logic (SEC-10)', () => {
  it('SEC-10 reads a security finding from its title when the category is logic', () => {
    expect(isSecurityFinding('logic', 'Bearer token is written to the logs')).toBe(true);
    expect(isSecurityFinding('logic', 'API key hard-coded in the client')).toBe(true);
    expect(isSecurityFinding('logic', 'SQL injection through the id parameter')).toBe(true);
    expect(isSecurityFinding('Security', 'Anything')).toBe(true);
    expect(isSecurityFinding('logic', 'NoSQL injection in the user lookup')).toBe(true);
    expect(isSecurityFinding('logic', 'Deserialization of untrusted data')).toBe(true);
  });

  it('SEC-10 leaves ordinary findings out', () => {
    expect(isSecurityFinding('logic', 'Off-by-one in the pager')).toBe(false);
    expect(isSecurityFinding('style', 'Token count helper is misnamed')).toBe(false);
    expect(isSecurityFinding('style', 'Avoid dependency injection in route handlers')).toBe(false);
    expect(isSecurityFinding('logic', 'Avoid repeated deserialization in the loop')).toBe(false);
    expect(isSecurityFinding('style', 'Constructor injection hides the dependency')).toBe(false);
    expect(isSecurityFinding('logic', 'Insecure deserialization of the uploaded file')).toBe(true);
  });

  it('SEC-10 lists a logic-category finding whose title reads as a leak', () => {
    const jobs = [{
      id: 'a', generation: 1, owner: 'acme', repo: 'app', number: 7, status: 'completed', pullState: 'open',
      createdAt: Date.parse('2026-12-29T10:00:00Z'), head: 'f'.repeat(40), installationId: 1, title: 'PR 7', author: 'ada',
    } as Job];
    const load = () => ({
      findings: [
        { path: 'src/auth.ts', line: 4, side: 'RIGHT' as const, severity: 'P0' as const, title: 'Bearer token is written to the logs', body: 'The login path logs it.', category: 'logic' },
        { path: 'src/pager.ts', line: 9, side: 'RIGHT' as const, severity: 'P2' as const, title: 'Off-by-one in the pager', body: 'The last page is skipped.', category: 'logic' },
      ],
      outsideDiff: [],
    });
    const overview = securityOverviewReport(jobs, new Date('2026-12-30T12:00:00Z'), load);
    expect(overview.findings.map((finding) => finding.title)).toEqual(['Bearer token is written to the logs']);
  });
});
