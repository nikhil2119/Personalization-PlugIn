/**
 * Developer Personalization — Git identity detection.
 *
 * Reads `git config user.email` and `git config user.name` via Node's
 * `child_process`. All failures (git not installed, not a Git repository,
 * missing config, invalid values) degrade gracefully to `null` so callers
 * can fall back to manual identity.
 *
 * This module knows nothing about OpenCode's storage or profile layer — it
 * only returns raw Git identity values. Normalization and resolution live
 * in sibling modules.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitIdentity {
  /** Raw value of `git config user.email`, or null when unavailable. */
  readonly email: string | null;
  /** Raw value of `git config user.name`, or null when unavailable. */
  readonly name: string | null;
}

/** Run a `git` command and return trimmed stdout, or null on any failure. */
async function runGit(
  args: readonly string[],
  cwd?: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 5000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    // git not installed, not a repo, config not set, etc. → treat as absent.
    return null;
  }
}

/**
 * Read `git config user.email`. Returns null when git is unavailable, the
 * working directory is not inside a Git repository, or the key is unset.
 * Global Git config is never used outside a repository.
 */
export async function detectGitEmail(
  cwd?: string,
): Promise<string | null> {
  if (cwd !== undefined && !(await isGitDirectory(cwd))) {
    return null;
  }
  return runGit(['config', '--get', 'user.email'], cwd);
}

/**
 * Read `git config user.name`. Returns null when git is unavailable, the
 * working directory is not inside a Git repository, or the key is unset.
 * Global Git config is never used outside a repository.
 */
export async function detectGitName(
  cwd?: string,
): Promise<string | null> {
  if (cwd !== undefined && !(await isGitDirectory(cwd))) {
    return null;
  }
  return runGit(['config', '--get', 'user.name'], cwd);
}

/**
 * Read both Git identity fields in parallel.
 */
export async function detectGitIdentity(
  cwd?: string,
): Promise<GitIdentity> {
  const [email, name] = await Promise.all([
    detectGitEmail(cwd),
    detectGitName(cwd),
  ]);
  return { email, name };
}

/**
 * Check whether the given directory is inside a Git work tree.
 */
export async function isGitDirectory(cwd?: string): Promise<boolean> {
  const result = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  return result === 'true';
}

/**
 * Read the `origin` remote URL for the Git repository at `cwd`, or null when unavailable.
 */
export async function detectGitRemoteUrl(cwd?: string): Promise<string | null> {
  if (cwd !== undefined && !(await isGitDirectory(cwd))) {
    return null;
  }
  return runGit(['remote', 'get-url', 'origin'], cwd);
}

/**
 * Extract a GitHub `owner/repo` slug from an HTTPS or SSH remote URL, or null
 * if the remote does not point to github.com.
 */
export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const match = trimmed.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  return match ? match[1] : null;
}
