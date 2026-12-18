/**
 * `npm run doctor` — the preflight a first-time deployer runs. The same checks
 * back the dashboard's Setup page ("Ready" step); see doctor-run.ts.
 *
 * It reads the Setup page's settings from DATA_DIR the way the worker does, so
 * values saved in the dashboard and values in .env are checked together, with
 * .env winning. Nothing it prints is a secret, and the exit code is non-zero
 * when any check fails.
 */
import { formatResult } from './doctor-checks.ts';
import { runDoctor } from './doctor-run.ts';
import { redact } from './redact.ts';
import { SettingsStore } from './settings-store.ts';

const env = process.env;
const settings = new SettingsStore(env);
if (settings.error) console.error(settings.error);

function positiveNumber(value: string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

console.info('Open Greptile doctor — checking the real path\n');
const results = await runDoctor({
  env,
  modelTimeoutMs: positiveNumber(env.DOCTOR_MODEL_TIMEOUT_MS),
  // Printed as each completes, so a slow model check does not hide the rest.
  report: (result) => console.info(redact(formatResult(result), env)),
});

const failed = results.filter((result) => !result.ok).length;
console.info('');
console.info(redact(failed
  ? `${results.length - failed} passed, ${failed} failed. Fix the failing check${failed === 1 ? '' : 's'} on the dashboard's Setup page (or in .env) and run \`npm run doctor\` again.`
  : `${results.length} checks passed. The worker is ready: start it with \`npm start\`.`, env));
process.exitCode = failed ? 1 : 0;
