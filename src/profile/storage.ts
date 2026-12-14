/**
 * Developer Personalization — storage layer.
 *
 * Persists profiles using the verified OpenCode `context.storage` API
 * (get/set/remove/scan). Storage keys are explicitly namespaced by both
 * developer identity and repository identity; storage is NOT assumed to be
 * isolated by repository. All profile data stays local to OpenCode's plugin
 * storage and is never written into the shared repository.
 *
 * The functions here accept a `StorageDomain` directly so they are decoupled
 * from the full OpenCode `Context` and can be exercised without a running
 * OpenCode host. Identity detection and repository discovery are not part of
 * this stage; caller-supplied identity strings are used as-is.
 *
 * Storage model:
 *   - Global profile: a complete DeveloperProfile (defaults filled in).
 *   - Repository override: a partial RepoOverride containing ONLY the fields
 *     explicitly set for that repo. This keeps `resolveEffectiveProfile` from
 *     clobbering global values with repo defaults.
 */

import type { StorageDomain } from '@opencode/plugin/promise/storage';
import type {
  DeveloperProfile,
  ProfileInput,
  RepoOverride,
} from './schema.js';
import {
  PLUGIN_NAMESPACE,
  SCHEMA_VERSION,
  buildProfile,
  buildRepoOverride,
  nowIso,
  safeProfile,
  safeRepoOverride,
} from './schema.js';

/** Stored value type, derived from the verified StorageDomain.set signature. */
type StoredValue = Parameters<StorageDomain['set']>[1];

const PROFILE_LEVEL_GLOBAL = 'global';
const PROFILE_LEVEL_REPO = 'repo';

/** Storage key for a global developer profile. */
export function globalProfileKey(developerId: string): string {
  return `${PLUGIN_NAMESPACE}:profile:${PROFILE_LEVEL_GLOBAL}:${developerId}`;
}

/** Storage key for a repository-specific profile override. */
export function repoProfileKey(developerId: string, repoId: string): string {
  return `${PLUGIN_NAMESPACE}:profile:${PROFILE_LEVEL_REPO}:${developerId}:${repoId}`;
}

/** Read the global developer profile, returning null if missing or invalid. */
export async function readProfile(
  storage: StorageDomain,
  developerId: string,
): Promise<DeveloperProfile | null> {
  const raw = await storage.get(globalProfileKey(developerId));
  return safeProfile(raw);
}

/** Read repository-specific overrides for a developer in one repository. */
export async function readRepoOverrides(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
): Promise<RepoOverride | null> {
  const raw = await storage.get(repoProfileKey(developerId, repoId));
  return safeRepoOverride(raw);
}

/**
 * Create a new profile. Rejects if a profile already exists at the target
 * key (use `updateProfile` to modify an existing profile).
 *
 * For a repository (`repoId` given), stores a partial override with only the
 * explicitly-set fields.
 */
export async function createProfile(
  storage: StorageDomain,
  developerId: string,
  input: ProfileInput,
  repoId?: string,
): Promise<DeveloperProfile | RepoOverride> {
  const key = repoId ? repoProfileKey(developerId, repoId) : globalProfileKey(developerId);
  const existing = await storage.get(key);
  if (existing !== undefined) {
    throw new Error(`Profile already exists at ${key}`);
  }
  const stored = repoId
    ? buildRepoOverride(developerId, input)
    : buildProfile(developerId, input);
  await storage.set(key, stored as unknown as StoredValue);
  return stored;
}

/**
 * Update (shallow-merge) an existing profile. Creates the profile when none
 * exists. Only fields present in `updates` are replaced.
 *
 * For a repository, merges into the partial repo override.
 */
export async function updateProfile(
  storage: StorageDomain,
  developerId: string,
  updates: ProfileInput,
  repoId?: string,
): Promise<DeveloperProfile | RepoOverride> {
  const key = repoId ? repoProfileKey(developerId, repoId) : globalProfileKey(developerId);

  if (repoId) {
    const existing = await readRepoOverrides(storage, developerId, repoId);
    const merged: RepoOverride = {
      developerId,
      ...(existing ?? {}),
      ...updates,
      updatedAt: nowIso(),
      schemaVersion: SCHEMA_VERSION,
    };
    await storage.set(key, merged as unknown as StoredValue);
    return merged;
  }

  const existing = await readProfile(storage, developerId);
  const merged: DeveloperProfile = {
    ...(existing ?? buildProfile(developerId)),
    ...updates,
    developerId,
    updatedAt: nowIso(),
    schemaVersion: SCHEMA_VERSION,
  };
  await storage.set(key, merged as unknown as StoredValue);
  return merged;
}

/**
 * Resolve the effective profile for a developer in a repository.
 *
 * Resolution order (later wins):
 *  1. defaults (when no global profile exists)
 *  2. global developer profile
 *  3. repository-specific overrides (only explicitly-set fields)
 *
 * Returns a fully-populated profile even when nothing is stored.
 */
export async function resolveEffectiveProfile(
  storage: StorageDomain,
  developerId: string,
  repoId?: string,
): Promise<DeveloperProfile> {
  const globalProfile = await readProfile(storage, developerId);
  const base = globalProfile ?? buildProfile(developerId);

  if (!repoId) {
    return base;
  }

  const repoOverride = await readRepoOverrides(storage, developerId, repoId);
  if (!repoOverride) {
    return base;
  }

  return {
    ...base,
    ...repoOverride,
    developerId,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: nowIso(),
  } as DeveloperProfile;
}

/**
 * Remove a profile (global or repo-specific). Returns true when a profile
 * was removed, false when none existed.
 */
export async function resetProfile(
  storage: StorageDomain,
  developerId: string,
  repoId?: string,
): Promise<boolean> {
  const key = repoId ? repoProfileKey(developerId, repoId) : globalProfileKey(developerId);
  const existing = await storage.get(key);
  if (existing === undefined) {
    return false;
  }
  await storage.remove(key);
  return true;
}
