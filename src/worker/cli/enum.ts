/**
 * CLI-140: matches a flag value against its accepted choices in any letter case and returns the canonical choice,
 * so `--status completed` sends `COMPLETED` and `--layout DIFF` reads as `diff`. Returns undefined for no match.
 */
export function matchChoice<T extends string>(value: string, choices: readonly T[]): T | undefined {
  const wanted = value.toLowerCase();
  return choices.find((choice) => choice.toLowerCase() === wanted);
}
