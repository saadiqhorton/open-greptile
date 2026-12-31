import type { ReviewTier } from '../review/tier-contract.ts';
const loginPattern = /^[A-Za-z0-9-]{1,39}$/;
const githubName = /^[A-Za-z0-9_.-]{1,100}$/;
const trustedAssociations: Record<string, true> = { OWNER: true, MEMBER: true, COLLABORATOR: true };
const maxInstructionChars = 2_000;

export class CommentCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommentCommandError';
  }
}

export type ParsedCommand = { command: 'flowcheck' | 'review' | 'question'; instructions?: string; reviewDraft?: true; requestedTier?: ReviewTier | 'AUTO' };

export type IssueCommentCommand = ParsedCommand & {
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  number: number;
  commentId: number;
  author: string;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function blank(text: string) {
  return text.replace(/[^\n]/g, ' ');
}

// Same-length copy of the body with fenced code, quoted lines and inline code blanked out,
// so a mention found in it is one a person meant to address the bot.
function maskCode(body: string) {
  let fence: string | undefined;
  return body.split('\n').map((line) => {
    const trimmed = line.trimStart();
    if (fence) {
      const closing = /^(`{3,}|~{3,})[ \t\r]*$/.exec(trimmed)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      return blank(line);
    }
    const opening = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (opening) {
      fence = opening;
      return blank(line);
    }
    if (trimmed.startsWith('>')) return blank(line);
    return line.replace(/(`+)[\s\S]*?\1/g, blank);
  }).join('\n');
}

export function parseCommand(body: string, botLogin: string): ParsedCommand | null {
  if (!loginPattern.test(botLogin)) throw new CommentCommandError('bot login is invalid');
  const mention = new RegExp(`(?<![A-Za-z0-9_.-])@${botLogin}(?:\\[bot\\])?(?![A-Za-z0-9_\\[-])`, 'i');
  const match = mention.exec(maskCode(body));
  if (!match) return null;

  const rest = body.slice(match.index + match[0].length);
  const keyword = /^[ \t]*(flowcheck|review)(?=\s|$)/i.exec(rest);
  const isReview = keyword?.[1].toLowerCase() === 'review';
  // `review this draft` asks for one review of a draft pull request, regardless of the draft opt-in (TRIG-4).
  const draftPhrase = isReview ? /^[ \t]+this[ \t]+draft(?=[\s.!,?]|$)[.!,?]*/i.exec(rest.slice(keyword[0].length)) : null;
  // `review this at apex` (or base, plus, auto) asks for that tier on this head (TIER-23); other words stay instructions.
  const tierPhrase = isReview && !draftPhrase
    ? /^[ \t]+this[ \t]+at[ \t]+(base|plus|apex|auto)(?=[\s.!,?]|$)[.!,?]*/i.exec(rest.slice(keyword[0].length))
    : null;
  const phrase = draftPhrase ?? tierPhrase;
  const text = rest.slice((keyword?.[0].length ?? 0) + (phrase?.[0].length ?? 0)).trim();
  const instructions = Array.from(text).slice(0, maxInstructionChars).join('');
  if (!keyword && text.endsWith('?')) return { command: 'question', instructions };
  const command = keyword?.[1].toLowerCase() === 'flowcheck' ? 'flowcheck' : 'review';
  const requestedTier = tierPhrase ? tierPhrase[1].toUpperCase() as ReviewTier | 'AUTO' : undefined;
  return {
    command,
    ...(instructions ? { instructions } : {}),
    ...(draftPhrase ? { reviewDraft: true as const } : {}),
    ...(requestedTier ? { requestedTier } : {}),
  };
}

export function projectIssueComment(
  raw: unknown,
  allowedInstallationId: number,
  botLogin: string,
): IssueCommentCommand | null {
  const payload = object(raw);
  if (!payload || payload.action !== 'created') return null;
  const issue = object(payload.issue);
  const comment = object(payload.comment);
  const repository = object(payload.repository);
  const installationId = object(payload.installation)?.id;
  const repositoryId = repository?.id;
  const owner = object(repository?.owner)?.login;
  const repo = repository?.name;
  const number = issue?.number;
  const commentId = comment?.id;
  const author = object(comment?.user)?.login;
  const association = comment?.author_association;
  const body = comment?.body;

  if (installationId !== allowedInstallationId || !positiveInteger(installationId) ||
    !positiveInteger(repositoryId) || !positiveInteger(number) ||
    typeof owner !== 'string' || !githubName.test(owner) ||
    typeof repo !== 'string' || !githubName.test(repo) || repo === '.' || repo === '..' ||
    !object(issue?.pull_request) || issue?.state !== 'open' ||
    !positiveInteger(commentId) || object(comment?.user)?.type !== 'User' ||
    typeof author !== 'string' || !loginPattern.test(author) ||
    typeof association !== 'string' || trustedAssociations[association] !== true ||
    typeof body !== 'string') {
    return null;
  }

  const command = parseCommand(body, botLogin);
  if (!command) return null;
  return {
    installationId,
    repositoryId,
    owner,
    repo,
    number,
    commentId,
    author,
    command: command.command,
    ...(command.instructions ? { instructions: command.instructions } : {}),
    ...(command.reviewDraft ? { reviewDraft: true as const } : {}),
    ...(command.requestedTier ? { requestedTier: command.requestedTier } : {}),
  };
}
