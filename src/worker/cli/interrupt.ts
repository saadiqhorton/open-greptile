/** Ctrl+C exits with 130, the code a shell reports for SIGINT, instead of Node's default signal exit. */
export function installInterruptHandler(exit: (code: number) => void = (code) => process.exit(code)): void {
  process.once('SIGINT', () => exit(130));
}
