/**
 * Developer Personalization — profile module public API.
 *
 * Re-exports the profile schema and storage layer. Stage 1 covers schema +
 * storage only; no commands, skills or context injection are wired here.
 */

export {
  PLUGIN_NAMESPACE,
  SCHEMA_VERSION,
  buildProfile,
  buildRepoOverride,
  isDeveloperProfile,
  isRepoOverride,
  safeProfile,
  safeRepoOverride,
  nowIso,
  DEFAULT_PROFILE,
} from './schema.js';
export type {
  DeveloperProfile,
  ProfileInput,
  RepoOverride,
  RepoOverrideInput,
  PreferenceSource,
  ExplanationDepth,
} from './schema.js';
export {
  globalProfileKey,
  repoProfileKey,
  readProfile,
  createProfile,
  updateProfile,
  readRepoOverrides,
  resolveEffectiveProfile,
  resetProfile,
} from './storage.js';
