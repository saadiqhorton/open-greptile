import { beforeAll, describe, expect, it, vi } from 'vitest';
import { postQuestionAnswerWith } from './github.ts';

const target = { owner: 'example', repo: 'repo', number: 17, commentId: 91 };

function fakeClient() {
  const comments: { id: number; body: string; user?: { login: string } }[] = [];
  const client = {
    listComments: vi.fn(async () => comments.slice()),
    createComment: vi.fn(async (query: { body: string }) => {
      comments.push({ id: comments.length + 1, body: query.body, user: { login: 'open-greptile[bot]' } });
      return {};
    }),
  };
  return { client, comments };
}

describe('TRIG-23 question answer posting', () => {
  beforeAll(() => { process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]'; });

  it('TRIG-23 posts its answer when another participant quotes the marker', async () => {
    const { client, comments } = fakeClient();
    comments.push({ id: 1, body: '<!-- open-greptile-answer:91 -->', user: { login: 'someone' } });
    expect(await postQuestionAnswerWith(client, target, 'It retries three times.')).toBe(true);
  });

  it('TRIG-23 posts the answer as one marked issue comment per asking comment', async () => {
    const { client } = fakeClient();
    expect(await postQuestionAnswerWith(client, target, 'It retries three times.')).toBe(true);
    expect(client.createComment).toHaveBeenCalledOnce();
    expect(client.createComment).toHaveBeenCalledWith({
      owner: 'example', repo: 'repo', issue_number: 17,
      body: expect.stringMatching(/^<!-- open-greptile-answer:91 -->\n\n/),
    });
  });

  it('TRIG-23 does not post a second answer when the webhook is redelivered', async () => {
    const { client } = fakeClient();
    await postQuestionAnswerWith(client, target, 'It retries three times.');
    expect(await postQuestionAnswerWith(client, target, 'It retries three times.')).toBe(false);
    expect(client.createComment).toHaveBeenCalledOnce();
  });
});
