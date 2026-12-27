import { describe, expect, it } from 'vitest';
import { parseCommand } from './comment-command.ts';

const bot = 'open-greptile';

describe('parseCommand tier requests', () => {
  it('TIER-4 reads review this at apex as an apex request', () => {
    expect(parseCommand(`@${bot} review this at apex`, bot)).toMatchObject({ command: 'review', requestedTier: 'APEX' });
  });

  it('TIER-4 reads review this at base as a base request', () => {
    expect(parseCommand(`@${bot} review this at base`, bot)).toMatchObject({ command: 'review', requestedTier: 'BASE' });
  });

  it('TIER-4 reads review this at plus as a plus request', () => {
    expect(parseCommand(`@${bot} review this at plus`, bot)).toMatchObject({ command: 'review', requestedTier: 'PLUS' });
  });

  it('TIER-4 reads review this at auto as an automatic request', () => {
    expect(parseCommand(`@${bot} review this at auto`, bot)).toMatchObject({ command: 'review', requestedTier: 'AUTO' });
  });

  it('TIER-4 matches the tier word without regard to case', () => {
    expect(parseCommand(`@${bot} review this at ApEx`, bot)).toMatchObject({ requestedTier: 'APEX' });
  });

  it('TIER-4 keeps an unknown tier word as instructions and sets no tier', () => {
    const parsed = parseCommand(`@${bot} review this at mega`, bot);
    expect(parsed?.requestedTier).toBeUndefined();
    expect(parsed?.instructions).toContain('mega');
  });

  it('TIER-4 gives a bare review no tier request', () => {
    expect(parseCommand(`@${bot} review`, bot)?.requestedTier).toBeUndefined();
  });
});
