# Examples

Short, adaptable examples for steps 1, 3, and 5. Change paths and commands to fit the repo.

## One-command gate (step 1)

`scripts/check.sh`:

```bash
#!/usr/bin/env bash
# The one command an agent must pass before finishing.
set -uo pipefail
fail=0
for step in "npm run typecheck" "npm run lint" "npm test" "npm run build"; do
  echo "== $step"
  if ! bash -c "$step"; then
    echo "FAIL: $step"
    fail=1
  fi
done
exit "$fail"
```

It runs every step even after one fails, so the agent sees all failures at once, and exits non-zero if any failed. Add the e2e command once it is fast enough to run often; otherwise run e2e in CI.

Prove the gate works (step 8): break something it covers, for example add a type error, run `./scripts/check.sh`, and confirm it prints `FAIL:` and exits non-zero. Then undo the break.

## Playwright test skeleton (step 3)

Each test seeds its own data through a fixture and finds controls by label.

```ts
// e2e/fixtures.ts
import { test as base } from "@playwright/test";

type Seeded = { user: { email: string; password: string } };

export const test = base.extend<Seeded>({
  user: async ({ request }, use, testInfo) => {
    // Unique per test, so tests can run in parallel without sharing data.
    const email = `user-${testInfo.testId}-${Date.now()}@example.test`;
    const password = "correct-horse-battery";
    await request.post("/api/test/seed-user", { data: { email, password } });
    await use({ email, password });
  },
});
export { expect } from "@playwright/test";
```

```ts
// e2e/sign-in.spec.ts
import { test, expect } from "./fixtures";

test("a seeded user can sign in and sees the dashboard", async ({ page, user }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  // Wait for the page to show the result, never a fixed sleep.
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  // Second checkpoint: the account menu shows the same user.
  await expect(page.getByRole("button", { name: "Account" })).toContainText(user.email);
});
```

Run it with one command, for example `npx playwright test`.

## fast-check property (step 5)

Two paired properties for a shipping fee, so a fee that always returns 0 cannot pass:

```ts
import fc from "fast-check";
import { shippingFee } from "../src/shipping";

const FLAT_RATE = 4.99;
const order = fc.record({
  subtotal: fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100),
  freeShippingCode: fc.boolean(),
});

// Boundary: the fee is never negative.
fc.assert(fc.property(order, (o) => shippingFee(o) >= 0));

// Paired: with no free-shipping code, the fee is exactly the flat rate.
fc.assert(
  fc.property(order, (o) => o.freeShippingCode || shippingFee(o) === FLAT_RATE),
);
```
