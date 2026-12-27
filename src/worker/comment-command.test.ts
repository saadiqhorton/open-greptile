import { describe, expect, it } from 'vitest';
import { CommentCommandError, parseCommand, projectIssueComment } from './comment-command.ts';

const bot = 'open-greptile';

function payload(partial: { body?: string; action?: string; association?: string; userType?: string; state?: string; pullRequest?: boolean; installationId?: number; owner?: string; repo?: string } = {}) {
  return {
    action: partial.action ?? 'created',
    installation: { id: partial.installationId ?? 7 },
    repository: { id: 11, name: partial.repo ?? 'app', owner: { login: partial.owner ?? 'acme' } },
    issue: {
      number: 42,
      state: partial.state ?? 'open',
      ...(partial.pullRequest === false ? {} : { pull_request: { url: 'https://example.test/pr/42' } }),
    },
    comment: {
      id: 99,
      body: partial.body ?? `@${bot} flowcheck`,
      author_association: partial.association ?? 'OWNER',
      user: { login: 'maintainer', type: partial.userType ?? 'User' },
    },
  };
}

describe('parseCommand', () => {
  it('reads the flowcheck command without instructions', () => {
    expect(parseCommand(`@${bot} flowcheck`, bot)).toEqual({ command: 'flowcheck' });
  });

  it('matches the bot login without regard to case', () => {
    expect(parseCommand('@OPEN-Greptile FLOWCHECK', bot)).toEqual({ command: 'flowcheck' });
  });

  it('accepts the [bot] form of the mention', () => {
    expect(parseCommand(`@${bot}[bot] review`, bot)).toEqual({ command: 'review' });
  });

  it('treats a bare mention as review', () => {
    expect(parseCommand(`@${bot}`, bot)).toEqual({ command: 'review' });
  });

  it('keeps the text after review as instructions', () => {
    expect(parseCommand(`@${bot} review   focus on the\nlogin  flow  `, bot)).toEqual({
      command: 'review',
      instructions: 'focus on the\nlogin  flow',
    });
  });

  it('TRIG-4 reads review this draft as one draft review without instructions', () => {
    expect(parseCommand(`@${bot} review this draft`, bot)).toEqual({ command: 'review', reviewDraft: true });
  });

  it('TRIG-4 keeps the text after review this draft as instructions', () => {
    expect(parseCommand(`@${bot} review this draft focus on auth`, bot)).toEqual({
      command: 'review',
      instructions: 'focus on auth',
      reviewDraft: true,
    });
  });

  it.each(['.', '!', ',', '?'])('TRIG-4 reads review this draft followed by %s as the draft request', (mark) => {
    expect(parseCommand(`@${bot} review this draft${mark}`, bot)).toEqual({ command: 'review', reviewDraft: true });
  });

  it('TRIG-4 does not read review this drafting as the draft request', () => {
    expect(parseCommand(`@${bot} review this drafting`, bot)).toEqual({
      command: 'review',
      instructions: 'this drafting',
    });
  });

  it('gives a bare mention with text as review with instructions', () => {
    expect(parseCommand(`please look, @${bot} check the cache`, bot)).toEqual({
      command: 'review',
      instructions: 'check the cache',
    });
  });

  it('keeps instructions after flowcheck', () => {
    expect(parseCommand(`@${bot} flowcheck only the checkout page`, bot)).toEqual({
      command: 'flowcheck',
      instructions: 'only the checkout page',
    });
  });

  it('does not read a longer word as the command', () => {
    expect(parseCommand(`@${bot} reviewer`, bot)).toEqual({ command: 'review', instructions: 'reviewer' });
    expect(parseCommand(`@${bot} flowchecks`, bot)).toEqual({ command: 'review', instructions: 'flowchecks' });
  });

  it('caps instructions at 2,000 characters', () => {
    const text = 'a'.repeat(2_500);
    expect(parseCommand(`@${bot} review ${text}`, bot)).toEqual({
      command: 'review',
      instructions: 'a'.repeat(2_000),
    });
  });

  it('counts characters, not UTF-16 units, toward the cap', () => {
    const text = '😀'.repeat(2_001);
    const parsed = parseCommand(`@${bot} review ${text}`, bot);
    expect(Array.from(parsed?.instructions ?? '')).toHaveLength(2_000);
  });

  it('returns null when the bot is not mentioned', () => {
    expect(parseCommand('flowcheck please', bot)).toBeNull();
    expect(parseCommand('', bot)).toBeNull();
  });

  it('ignores mentions of other users', () => {
    expect(parseCommand('@someone-else flowcheck', bot)).toBeNull();
  });

  it('ignores a mention that is part of a longer login', () => {
    expect(parseCommand(`@${bot}-helper flowcheck`, bot)).toBeNull();
    expect(parseCommand(`@${bot}x flowcheck`, bot)).toBeNull();
    expect(parseCommand(`@${bot}_x flowcheck`, bot)).toBeNull();
    expect(parseCommand(`@${bot}[bots] flowcheck`, bot)).toBeNull();
  });

  it('ignores a mention inside an email-like word', () => {
    expect(parseCommand(`mail me at dev@${bot} flowcheck`, bot)).toBeNull();
  });

  it('ignores a mention inside a fenced code block', () => {
    expect(parseCommand(`\`\`\`\n@${bot} flowcheck\n\`\`\``, bot)).toBeNull();
    expect(parseCommand(`~~~ts\n@${bot} review\n~~~`, bot)).toBeNull();
  });

  it('reads a mention that follows a fenced code block', () => {
    expect(parseCommand(`\`\`\`\nlog line\n\`\`\`\n@${bot} flowcheck`, bot)).toEqual({ command: 'flowcheck' });
  });

  it('ignores a mention inside inline code', () => {
    expect(parseCommand(`run \`@${bot} flowcheck\` to test`, bot)).toBeNull();
  });

  it('ignores a mention on a quoted line', () => {
    expect(parseCommand(`> @${bot} flowcheck`, bot)).toBeNull();
    expect(parseCommand(`> quoted\n>@${bot} review`, bot)).toBeNull();
  });

  it('reads a mention on a line after a quoted line', () => {
    expect(parseCommand(`> earlier text\n@${bot} flowcheck`, bot)).toEqual({ command: 'flowcheck' });
  });

  it('rejects a bot login that is not a valid GitHub login', () => {
    expect(() => parseCommand(`@${bot} flowcheck`, 'bad_login')).toThrow(CommentCommandError);
    expect(() => parseCommand(`@${bot} flowcheck`, '')).toThrow(CommentCommandError);
  });
});

describe('projectIssueComment', () => {
  it('projects a created comment from a trusted user on an open pull request', () => {
    expect(projectIssueComment(payload(), 7, bot)).toStrictEqual({
      installationId: 7,
      repositoryId: 11,
      owner: 'acme',
      repo: 'app',
      number: 42,
      commentId: 99,
      author: 'maintainer',
      command: 'flowcheck',
    });
  });

  it('includes instructions when the comment has them', () => {
    const projected = projectIssueComment(payload({ body: `@${bot} review tests only` }), 7, bot);
    expect(projected).toMatchObject({ command: 'review', instructions: 'tests only' });
  });

  it('accepts MEMBER and COLLABORATOR but not other associations', () => {
    expect(projectIssueComment(payload({ association: 'MEMBER' }), 7, bot)).not.toBeNull();
    expect(projectIssueComment(payload({ association: 'COLLABORATOR' }), 7, bot)).not.toBeNull();
    expect(projectIssueComment(payload({ association: 'CONTRIBUTOR' }), 7, bot)).toBeNull();
    expect(projectIssueComment(payload({ association: 'NONE' }), 7, bot)).toBeNull();
    expect(projectIssueComment(payload({ association: 'constructor' }), 7, bot)).toBeNull();
  });

  it('ignores actions other than created', () => {
    expect(projectIssueComment(payload({ action: 'edited' }), 7, bot)).toBeNull();
    expect(projectIssueComment(payload({ action: 'deleted' }), 7, bot)).toBeNull();
  });

  it('ignores comments on an issue that is not a pull request', () => {
    expect(projectIssueComment(payload({ pullRequest: false }), 7, bot)).toBeNull();
  });

  it('ignores comments on a closed pull request', () => {
    expect(projectIssueComment(payload({ state: 'closed' }), 7, bot)).toBeNull();
  });

  it('ignores comments by a bot account', () => {
    expect(projectIssueComment(payload({ userType: 'Bot' }), 7, bot)).toBeNull();
  });

  it('ignores comments from another installation', () => {
    expect(projectIssueComment(payload({ installationId: 8 }), 7, bot)).toBeNull();
  });

  it('ignores comments that do not mention the bot', () => {
    expect(projectIssueComment(payload({ body: 'looks good' }), 7, bot)).toBeNull();
  });

  it('ignores a mention only inside code or quotes', () => {
    expect(projectIssueComment(payload({ body: `\`@${bot} flowcheck\`` }), 7, bot)).toBeNull();
  });

  it('rejects owner and repository names that GitHub would not allow', () => {
    expect(projectIssueComment(payload({ owner: 'bad/owner' }), 7, bot)).toBeNull();
    expect(projectIssueComment(payload({ repo: '..' }), 7, bot)).toBeNull();
  });

  it('rejects payloads that are not objects', () => {
    expect(projectIssueComment(null, 7, bot)).toBeNull();
    expect(projectIssueComment('created', 7, bot)).toBeNull();
    expect(projectIssueComment([], 7, bot)).toBeNull();
  });
});
