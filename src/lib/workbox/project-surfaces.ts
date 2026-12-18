import { git } from "../hn/gitread";

/**
 * Which top-level surfaces a project's UI offers. Hubnot projects carry
 * signed proposals rather than pull requests; the pull-request surface is a
 * migration-era import view, so it appears only when the repository
 * actually points at GitHub or has imported pull-request history to show.
 */
export function hasPullRequestSurface(repoPath: string): boolean {
  const remotes = git(repoPath, ["remote", "-v"]);
  if (!remotes.ok) return false;
  return /github\.com/i.test(remotes.out);
}
