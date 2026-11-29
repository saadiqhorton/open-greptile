import { safeGithubUrl } from "../api";

export function GithubEvidenceLink({ title, url }: { title: string; url: string }) {
  const href = safeGithubUrl(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{title} <span aria-hidden="true">↗</span></a> : <span>{title}</span>;
}
