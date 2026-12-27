import { describe, expect, it, vi } from 'vitest';
import { postQuestionAnswerWith } from './github.ts';

const target = { owner: 'example', repo: 'repo', number: 17, commentId: 91 };

function fakeClient() {
  const comments: { id: number; body: string }[] = [];
  const client = {
    listComments: vi.fn(async () => comments.slice()),
    createComment: vi.fn(async (query: { body: string }) => {
      comments.push({ id: comments.length + 1, body: query.body });
      return {};
    }),
  };
  return { client, comments };
}

describe('TRIG-23 question answer posting', () => {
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
