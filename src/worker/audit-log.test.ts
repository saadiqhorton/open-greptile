import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, AuditLogError, type AuditAction, type AuditRecord } from './audit-log.ts';

let database: DatabaseSync;
let log: AuditLog;

beforeEach(() => {
  database = new DatabaseSync(':memory:');
  log = new AuditLog(database);
});

const base: AuditRecord = { actor: 'alice', action: 'flow.create', scope: 'acme/web', at: 1000 };

describe('AuditLog.list ordering and paging', () => {
  it('lists the newest entry first', () => {
    log.record({ ...base, at: 1000, target: 'first' });
    log.record({ ...base, at: 3000, target: 'third' });
    log.record({ ...base, at: 2000, target: 'second' });
    expect(log.list().entries.map((entry) => entry.target)).toEqual(['third', 'second', 'first']);
  });

  it('pages through entries that share a timestamp without repeats or gaps', () => {
    for (let index = 0; index < 5; index++) log.record({ ...base, at: 500, target: `flow-${index}` });
    const seen: Array<string | undefined> = [];
    let before: number | undefined;
    do {
      const page = log.list({ limit: 2, before });
      seen.push(...page.entries.map((entry) => entry.target));
      before = page.nextBefore;
    } while (before !== undefined);
    expect(seen).toEqual(['flow-4', 'flow-3', 'flow-2', 'flow-1', 'flow-0']);
  });

  it('omits nextBefore on the last page', () => {
    log.record(base);
    expect(log.list()).not.toHaveProperty('nextBefore');
  });

  it('returns 50 entries by default and never more than 200', () => {
    for (let index = 0; index < 205; index++) log.record({ ...base, at: index });
    expect(log.list().entries).toHaveLength(50);
    expect(log.list({ limit: 500 }).entries).toHaveLength(200);
  });

  it('refuses a before cursor that names no entry', () => {
    log.record(base);
    expect(() => log.list({ before: 99 })).toThrow(AuditLogError);
  });

  it('refuses a limit that is not a positive integer', () => {
    expect(() => log.list({ limit: 0 })).toThrow(AuditLogError);
    expect(() => log.list({ limit: 1.5 })).toThrow(AuditLogError);
  });
});

describe('AuditLog.list filters', () => {
  it('matches scope without regard to case, and "*" only matches the organization', () => {
    log.record({ ...base, scope: 'Acme/Web', target: 'repo' });
    log.record({ ...base, scope: '*', target: 'org' });
    log.record({ ...base, scope: 'acme/api', target: 'other' });
    expect(log.list({ scope: 'ACME/web' }).entries.map((entry) => entry.target)).toEqual(['repo']);
    expect(log.list({ scope: '*' }).entries.map((entry) => entry.target)).toEqual(['org']);
  });

  it('keeps the scope casing the caller recorded', () => {
    log.record({ ...base, scope: 'Acme/Web' });
    expect(log.list().entries[0].scope).toBe('Acme/Web');
  });

  it('filters by action and by actor', () => {
    log.record({ ...base, action: 'flow.approve', actor: 'alice', target: 'a' });
    log.record({ ...base, action: 'flow.delete', actor: 'bob', target: 'b' });
    log.record({ ...base, action: 'flow.approve', actor: 'bob', target: 'c' });
    expect(log.list({ action: 'flow.approve' }).entries.map((entry) => entry.target)).toEqual(['c', 'a']);
    expect(log.list({ actor: 'bob' }).entries.map((entry) => entry.target)).toEqual(['c', 'b']);
  });
});

describe('AuditLog.record', () => {
  it('round-trips the target and a flat detail', () => {
    log.record({ ...base, target: 'checkout', detail: { count: 3, enabled: true, label: 'Pro' } });
    expect(log.list().entries[0]).toMatchObject({
      actor: 'alice',
      action: 'flow.create',
      scope: 'acme/web',
      target: 'checkout',
      at: 1000,
      detail: { count: 3, enabled: true, label: 'Pro' },
    });
  });

  it('keeps entries across a new AuditLog on the same database', () => {
    log.record(base);
    expect(new AuditLog(database).list().entries).toHaveLength(1);
  });

  it('refuses an unknown action, a bad scope, a bad timestamp and an empty actor', () => {
    expect(() => log.record({ ...base, action: 'flow.frobnicate' as AuditAction })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, scope: 'acme' })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, scope: 'a/b/c' })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, at: -1 })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, at: 1.5 })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, actor: '  ' })).toThrow(AuditLogError);
    expect(log.list().entries).toHaveLength(0);
  });

  it('refuses a detail key that looks like it holds a value', () => {
    for (const key of ['value', 'secret', 'token', 'password', 'apiKey', 'VARIABLE_VALUE']) {
      expect(() => log.record({ ...base, action: 'environment.variable.set', detail: { [key]: 'x' } })).toThrow(AuditLogError);
    }
    expect(log.list().entries).toHaveLength(0);
  });

  it('refuses a detail that is not flat', () => {
    expect(() => log.record({ ...base, detail: { nested: { a: 1 } } as unknown as Record<string, string> })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, detail: { list: [1] } as unknown as Record<string, string> })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, detail: { gone: null } as unknown as Record<string, string> })).toThrow(AuditLogError);
    expect(() => log.record({ ...base, detail: { size: Number.NaN } })).toThrow(AuditLogError);
  });

  it('accepts a detail of exactly 2,000 characters as JSON and refuses one more', () => {
    const fits = 'x'.repeat(2000 - '{"text":""}'.length);
    log.record({ ...base, detail: { text: fits } });
    expect(() => log.record({ ...base, detail: { text: `${fits}x` } })).toThrow(AuditLogError);
    expect(log.list().entries).toHaveLength(1);
  });
});
