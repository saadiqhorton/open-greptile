import { reviewTiers } from '../../review/tier-contract.ts';

/** The values `--tier` accepts: the three fixed tiers and AUTO (CLI-26, CLI-64). */
export const cliTierChoices = [...reviewTiers, 'AUTO'] as const;
export type CliTierChoice = (typeof cliTierChoices)[number];

/** The `--tier` help text, lower case as the flag is written: `base|plus|apex|auto`. */
export const cliTierUsage = cliTierChoices.map((choice) => choice.toLowerCase()).join('|');

/** CLI-140: the value matches in any letter case; anything else is refused with the accepted list (TIER-24). */
export function parseTierFlag(value: string): { tier: CliTierChoice } | { error: string } {
  const tier = value.toUpperCase();
  if ((cliTierChoices as readonly string[]).includes(tier)) return { tier: tier as CliTierChoice };
  return { error: `--tier must be one of ${cliTierUsage}; got "${value}".` };
}
