import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { getProvider, defaultProvider } from './config.ts';
import { parseReviewBatchChars, parseReviewBatchWorkers } from './config-schema.ts';
import { runReview } from '../review/index.ts';

const { values } = parseArgs({
  options: {
    base: { type: 'string' }, head: { type: 'string', default: 'HEAD' },
    repo: { type: 'string', default: '.' }, json: { type: 'boolean' },
    agent: { type: 'boolean' }, extras: { type: 'boolean' }, help: { type: 'boolean' },
  },
});

if (values.help || !values.base) {
  console.log('Usage: npm run review -- --base <ref> [--head HEAD] [--repo .] [--json | --agent] [--extras]');
  process.exitCode = values.help ? 0 : 2;
} else {
  try {
    const gitArgs = ['rev-parse', '--verify', '--end-of-options'];
    const sha = (ref: string) => execFileSync('git', [...gitArgs, ref + '^{commit}'], { cwd: values.repo, encoding: 'utf8' }).trim();
    const head = sha(values.head);
    const base = execFileSync('git', ['merge-base', sha(values.base), head], { cwd: values.repo, encoding: 'utf8' }).trim();
    const provider = getProvider(defaultProvider);
    // The same batching the worker uses, so a local run takes as long as a real review.
    const result = await runReview({
      base, head, repositoryPath: values.repo, provider,
      extras: values.extras,
      batchConcurrency: parseReviewBatchWorkers(process.env.REVIEW_BATCH_WORKERS),
      batchChars: parseReviewBatchChars(process.env.REVIEW_BATCH_CHARS),
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(values.agent ? 'Review these findings and propose patches for maintainer approval.' : result.summary);
      for (const finding of [...result.findings, ...result.outsideDiff]) {
        console.log(`\n${finding.path}:${finding.line} [${finding.severity}] ${finding.title}\n${finding.body}`);
        if (finding.suggestion) console.log(finding.suggestion);
      }
    }
  } catch {
    console.error('Review failed. Check the Git references and worker provider configuration.');
    process.exitCode = 1;
  }
}
