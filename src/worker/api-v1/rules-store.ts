import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../config.ts';

/**
 * Custom rules for /v1/custom-rules, kept in DATA_DIR/custom-rules.json. Written 0600 through
 * a temp file and a rename, as api-keys.json is. Every function here is synchronous, so a
 * read-modify-write cannot interleave with another request in this process.
 */
export const ruleStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED', 'IGNORED'] as const;
export type RuleStatus = (typeof ruleStatuses)[number];
export const ruleTypes = ['CUSTOM_INSTRUCTION', 'PATTERN'] as const;
export type RuleType = (typeof ruleTypes)[number];

export type Condition = { field: 'repository' | 'filepath'; operator: 'MATCHES'; value: string };
export type AndGroup = { AND: ScopeTerm[] };
export type OrGroup = { OR: ScopeTerm[] };
export type ScopeTerm = Condition | AndGroup | OrGroup;
/** `{}` applies everywhere; otherwise one AND or OR group. */
export type Scopes = Record<string, never> | ScopeTerm;

/** One observation that supports a rule: a finding URL or a feedback entry, with when it was recorded. */
export type RuleEvidence = {
  kind: 'finding' | 'feedback';
  url: string | null;
  recordedAt: string;
};

export type StoredRule = {
  id: string;
  type: RuleType;
  body: string;
  status: RuleStatus;
  scopes: Scopes;
  namespaceId: string | null;
  parentId: string | null;
  /** True for a rule OpenGreptile learned; absent reads as written by a person. */
  openGreptileGenerated?: boolean;
  /** Observations behind the rule, empty when none were recorded. Absent in records written before the field existed. */
  evidence?: RuleEvidence[];
  createdAt: string;
  updatedAt: string;
};

const fileName = 'custom-rules.json';

/** A missing file is an empty list; a damaged one throws so requests fail closed (500). */
function readRules(): StoredRule[] {
  const path = join(dataDir, fileName);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let value: { version?: unknown; rules?: unknown } | null;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (value?.version !== 1 || !Array.isArray(value.rules)) throw new Error(`${path} is damaged.`);
  // Tighten a file someone loosened by hand; it holds rule text an operator may not want shared.
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  // Records written before the flag existed were all person-written.
  return (value.rules as StoredRule[]).map((rule) => ({
    ...rule,
    openGreptileGenerated: rule.openGreptileGenerated === true,
    evidence: Array.isArray(rule.evidence) ? rule.evidence : [],
  }));
}

function writeRules(rules: StoredRule[]) {
  const path = join(dataDir, fileName);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, rules, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

/** Every stored rule, oldest first. */
export function listStoredRules(): StoredRule[] {
  return readRules();
}

export function findStoredRule(id: string): StoredRule | undefined {
  return readRules().find((rule) => rule.id === id);
}

/** Inserts a rule, or replaces the stored rule with the same id in place. */
export function saveRule(rule: StoredRule) {
  const rules = readRules();
  const index = rules.findIndex((stored) => stored.id === rule.id);
  if (index === -1) rules.push(rule);
  else rules[index] = rule;
  writeRules(rules);
}

/** Deletes a rule and, for a PATTERN rule, its children. Returns false when no rule has the id. */
export function deleteStoredRule(id: string): boolean {
  const rules = readRules();
  if (!rules.some((rule) => rule.id === id)) return false;
  writeRules(rules.filter((rule) => rule.id !== id && rule.parentId !== id));
  return true;
}
