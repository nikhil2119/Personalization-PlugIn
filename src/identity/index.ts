/**
 * Developer Personalization — identity module public API.
 *
 * Stage 2: developer identity detection (Git + manual fallback) and
 * repository identification from OpenCode's project context.
 *
 * Identity detection is separate from profile storage (Stage 1). The
 * storage functions from Stage 1 are reused by callers that need to
 * persist profiles keyed by developer and repository.
 */

export {
  manualIdentityKey,
  manualIdentityScope,
  setManualIdentity,
  getManualIdentity,
  clearManualIdentity,
  resolveDeveloperIdentity,
  resolveRepositoryIdentity,
  type ManualIdentityScope,
  type DeveloperIdentityResult,
  type RepositoryIdentityResult,
  type ResolveIdentityOptions,
} from './resolver.js';
export {
  detectGitEmail,
  detectGitName,
  detectGitIdentity,
  detectGitRemoteUrl,
  parseGitHubRepoSlug,
  isGitDirectory,
  type GitIdentity,
} from './git.js';
export {
  normalizeIdentity,
  normalizeRepoId,
  isValidNormalizedIdentity,
  isValidNormalizedRepoId,
} from './normalize.js';
