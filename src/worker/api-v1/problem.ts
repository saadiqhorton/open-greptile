import type { ServerResponse } from 'node:http';

/**
 * An error the v1 API returns to the client as RFC 9457 Problem Details. `code` is the
 * stable machine name (e.g. `bad_request`); clients branch on `type`, which is derived
 * from it, so `title` and `detail` are for humans only. `detail` must never carry
 * internal state; unexpected errors are not ApiProblems at all.
 */
export class ApiProblem extends Error {
  readonly status: number;
  readonly type: string;
  readonly title: string;
  readonly detail?: string;
  /** Response headers the problem needs, such as Retry-After. */
  headers?: Record<string, string>;
  /** The permission a 403 permission_required names, so the client knows what its key lacks. */
  permission?: string;

  constructor(status: number, code: string, title: string, detail?: string) {
    super(title);
    this.name = 'ApiProblem';
    this.status = status;
    this.type = code;
    this.title = title;
    if (detail !== undefined) this.detail = detail;
  }
}

export type ProblemBody = {
  type: string;
  title: string;
  status: number;
  detail?: string;
  permission?: string;
  instance?: string;
};

/** Writes the problem as application/problem+json. Headers already set on `res` are kept. */
export function sendProblem(res: ServerResponse, problem: ApiProblem, instance?: string) {
  const body: ProblemBody = {
    type: problem.type,
    title: problem.title,
    status: problem.status,
    ...(problem.detail !== undefined ? { detail: problem.detail } : {}),
    ...(problem.permission !== undefined ? { permission: problem.permission } : {}),
    ...(instance !== undefined ? { instance } : {}),
  };
  const json = JSON.stringify(body);
  res.writeHead(problem.status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
  });
  res.end(json);
}
