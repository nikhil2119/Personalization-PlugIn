/**
 * Developer Personalization — developer identity resolution.
 *
 * Combines Git identity detection with a manual override to produce a
 * stable developer identifier for profile storage keys. Also resolves the
 * repository identifier from OpenCode's project context.
 *
 * Resolution priority for the developer identity:
 *   1. Git `user.email`
 *   2. Git `user.name`
 *   3. Manual identity (set via `setManualIdentity`)
 *   4. Fallback: `unknown-developer`
 *
 * This module is intentionally separate from the profile storage layer —
 * it only produces identity strings. Storage functions from Stage 1 are
 * reused by the caller.
 */

import { userInfo } from 'node:os';
import type { Context } from '@opencode/plugin/promise/plugin';
import { detectGitIdentity, isGitDirectory } from './git.js';
import { PLUGIN_NAMESPACE } from '../profile/schema.js';
import {
  isValidNormalizedIdentity,
  isValidNormalizedRepoId,
  normalizeIdentity,
  normalizeRepoId,
} from './normalize.js';

/**
 * Scope for the persistent manual identity override.
 *
 * OpenCode's plugin `Context` does not expose a user/account identity — it
 * only provides the application info, the location (project + workspace) and
 * the plugin domains. The strongest stable boundary available locally is the
 * operating-system account combined with the OpenCode project ID, so manual
 * identities are namespaced by both:
 *
 *   developer-personalization:manual-identity:{osUser}:{projectId}
 *
 * This prevents one project's manual identity from leaking into another
 * project and different OS users from sharing an identity, while surviving
 * OpenCode restarts (OpenCode storage is persistent).
 */
export interface ManualIdentityScope {
  /** Normalized OS account name. */
  readonly osUser: string;
  /** Normalized OpenCode project ID. */
  readonly projectId: string;
}

/** Derive the manual-identity scope from the OpenCode context. */
export function manualIdentityScope(context: Context): ManualIdentityScope {
  let osUser = 'unknown-os-user';
  try {
    const normalized = normalizeIdentity(userInfo().username);
    if (normalized) osUser = normalized;
  } catch {
    // userInfo() can throw on systems without a passwd entry; keep the default.
  }
  const projectId = normalizeIdentity(context.location?.project?.id ?? '') || 'unknown-project';
  return { osUser, projectId };
}

/** Storage key for a scoped manual identity override. */
export function manualIdentityKey(scope: ManualIdentityScope): string {
  return `${PLUGIN_NAMESPACE}:manual-identity:${scope.osUser}:${scope.projectId}`;
}

/** Set a manual developer identity override (persisted to OpenCode storage). */
export async function setManualIdentity(
  context: Context,
  identity: string,
): Promise<void> {
  const key = manualIdentityKey(manualIdentityScope(context));
  const normalized = normalizeIdentity(identity);
  if (isValidNormalizedIdentity(normalized)) {
    await context.storage.set(key, normalized);
  } else {
    await context.storage.remove(key);
  }
}

/** Get the currently configured manual identity override, if any. */
export async function getManualIdentity(
  context: Context,
): Promise<string | null> {
  const raw = await context.storage.get(manualIdentityKey(manualIdentityScope(context)));
  if (raw === null || raw === undefined || typeof raw !== 'string') {
    return null;
  }
  return raw;
}

/** Clear the manual identity override (storage only). */
export async function clearManualIdentity(
  context: Context,
): Promise<void> {
  await context.storage.remove(manualIdentityKey(manualIdentityScope(context)));
}

const FALLBACK_IDENTITY = 'unknown-developer';

/** Internal result of resolving a developer identity. */
export interface DeveloperIdentityResult {
  /** Normalized, storage-key-safe developer identifier. */
  readonly developerId: string;
  /** Where the identity came from. */
  readonly source: 'git-email' | 'git-name' | 'manual' | 'fallback';
  /** Raw Git email (only when source is git-based). */
  readonly gitEmail: string | null;
  /** Raw Git name (only when source is git-based). */
  readonly gitName: string | null;
}

/** Internal result of resolving a repository identity. */
export interface RepositoryIdentityResult {
  /** Normalized, storage-key-safe repository identifier. */
  readonly repoId: string;
  /** Absolute project directory. */
  readonly directory: string;
  /** Canonical project path, if available. */
  readonly canonical: string | null;
}

/**
 * Options for `resolveDeveloperIdentity`. `gitIdentity` is a test seam that
 * bypasses real Git detection when provided.
 */
export interface ResolveIdentityOptions {
  /** Directory to run Git commands in (defaults to the project directory). */
  readonly cwd?: string;
  /** Override Git detection results (for testing). */
  readonly gitIdentity?: { readonly email: string | null; readonly name: string | null };
}

/**
 * Resolve the developer identity using the configured priority.
 * Never throws — falls back to `unknown-developer` on any failure.
 */
export async function resolveDeveloperIdentity(
  context: Context,
  options: ResolveIdentityOptions = {},
): Promise<DeveloperIdentityResult> {
  const { cwd, gitIdentity } = options;

  // Determine the working directory for Git commands.
  const gitCwd = cwd ?? context.location.project.directory;

  // 1. Git user.email (real detection or test override)
  let email: string | null = null;
  let name: string | null = null;
  if (gitIdentity) {
    email = gitIdentity.email;
    name = gitIdentity.name;
  } else {
    const detected = await detectGitIdentity(gitCwd);
    email = detected.email;
    name = detected.name;
  }

  if (email) {
    return {
      developerId: normalizeIdentity(email),
      source: 'git-email',
      gitEmail: email,
      gitName: name,
    };
  }

  // 2. Git user.name
  if (name) {
    return {
      developerId: normalizeIdentity(name),
      source: 'git-name',
      gitEmail: email,
      gitName: name,
    };
  }

  // 3. Manual fallback - read from persistent, context-scoped storage
  // (survives restarts; no module-level singleton that could leak across
  // sessions or projects).
  const manual = await getManualIdentity(context);
  if (manual) {
    return { developerId: manual, source: 'manual', gitEmail: null, gitName: null };
  }

  // 4. Fallback
  return {
    developerId: FALLBACK_IDENTITY,
    source: 'fallback',
    gitEmail: null,
    gitName: null,
  };
}

/**
 * Resolve the repository identity from OpenCode's project context.
 * Never throws.
 */
export function resolveRepositoryIdentity(
  context: Context,
): RepositoryIdentityResult {
  const { project } = context.location;
  return {
    repoId: normalizeRepoId(project.directory),
    directory: project.directory,
    canonical: project.canonical ?? null,
  };
}
