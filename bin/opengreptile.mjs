#!/usr/bin/env node
// Install from a checkout with `npm link`; Node 24 strips the types when it loads the CLI.
await import('../src/worker/cli.ts');
