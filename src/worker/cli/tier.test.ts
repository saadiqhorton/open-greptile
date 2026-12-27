import { describe, expect, it } from 'vitest';
import { cliTierChoices, cliTierUsage, parseTierFlag } from './tier.ts';

describe('CLI tier flag', () => {
  it('CLI-140 parseTierFlag accepts every tier in any letter case', () => {
    expect(parseTierFlag('base')).toEqual({ tier: 'BASE' });
    expect(parseTierFlag('Plus')).toEqual({ tier: 'PLUS' });
    expect(parseTierFlag('APEX')).toEqual({ tier: 'APEX' });
    expect(parseTierFlag('auto')).toEqual({ tier: 'AUTO' });
  });

  it('CLI-26 the tier flag help lists auto with the fixed tiers', () => {
    expect(cliTierUsage).toBe('base|plus|apex|auto');
    expect(cliTierChoices).toEqual(['BASE', 'PLUS', 'APEX', 'AUTO']);
  });

  it('TIER-24 parseTierFlag refuses an unknown tier and names the accepted values', () => {
    const result = parseTierFlag('ultra');
    expect(result).toHaveProperty('error');
    expect('error' in result && result.error).toContain('base|plus|apex|auto');
    expect('error' in result && result.error).toContain('"ultra"');
  });

  it('CLI-64 parseTierFlag returns the fixed tier for --tier PLUS', () => {
    expect(parseTierFlag('PLUS')).toEqual({ tier: 'PLUS' });
  });
});
