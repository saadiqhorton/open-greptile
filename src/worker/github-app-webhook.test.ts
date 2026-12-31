import { describe, expect, it } from 'vitest';
import { appEvents, buildManifest, validWebhookUrl } from './github-setup.ts';

describe('GitHub App webhook in the manifest (GIT-6)', () => {
  const manifest = buildManifest({
    name: 'open-greptile-abc123',
    dashboardOrigin: 'https://review.example.com',
    webhookUrl: 'https://review.example.com/github/webhook',
  });

  it('GIT-6 creates the webhook from hook_attributes with its url and active set', () => {
    expect(manifest.hook_attributes).toEqual({ url: 'https://review.example.com/github/webhook', active: true });
  });

  it('GIT-6 subscribes the App to the default_events the review needs', () => {
    expect(manifest.default_events).toEqual([...appEvents]);
    expect(manifest.default_events).toEqual(expect.arrayContaining(['pull_request', 'pull_request_review_comment', 'issue_comment']));
  });

  it('GIT-6 accepts only an https URL ending in /github/webhook (loopback http allowed for local runs)', () => {
    expect(validWebhookUrl('https://review.example.com/github/webhook')).toBe(true);
    expect(validWebhookUrl('http://localhost:3000/github/webhook')).toBe(true);
    expect(validWebhookUrl('http://review.example.com/github/webhook')).toBe(false);
    expect(validWebhookUrl('https://review.example.com/hook')).toBe(false);
    expect(validWebhookUrl('https://user:pass@review.example.com/github/webhook')).toBe(false);
    expect(validWebhookUrl('not a url')).toBe(false);
  });
});
