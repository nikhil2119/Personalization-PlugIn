/**
 * Developer Personalization — identity normalization.
 *
 * Normalizes developer identities and repository paths into safe, stable
 * identifiers for use in OpenCode storage keys. Storage keys use colons as
 * segment separators (e.g.
 * `developer-personalization:profile:repo:{developerId}:{repoId}`), so
 * identifiers must not contain characters that would break key parsing —
 * above all, colons.
 *
 * These are pure functions: same input always yields the same output, with
 * no side effects and no dependence on OpenCode's runtime.
 */

// Characters NOT allowed in a normalized developer identity. Emails keep `@`
// so `alice@example.com` round-trips; everything else unsafe becomes `-`.
const UNSAFE_IDENTITY_CHARS = /[^a-zA-Z0-9._@-]/g;
// Characters NOT allowed in a normalized repository id. Paths keep `/` so
// absolute paths round-trips; colons are blocked because they delimit key
// segments. Everything else unsafe becomes `-`.
const UNSAFE_REPO_CHARS = /[^a-zA-Z0-9._\/-]/g;
const COLLAPSE_DASHES = /-+/g;
const TRIM_DASHES = /^-|-$/g;

/**
 * Normalize a developer identity (Git email or name, or manual entry) into
 * a stable storage-key-safe identifier.
 *
 * - Trimmed and lowercased for case-insensitive matching.
 * - Unsafe characters (spaces, `<`, `>`, etc.) replaced with `-`.
 * - `@` is preserved so email addresses remain recognizable.
 * - Consecutive dashes collapsed, leading/trailing dashes removed.
 *
 * Examples:
 *   "Alice Smith"            -> "alice-smith"
 *   "alice@example.com"      -> "alice@example.com"
 *   "  Alice   Smith  "      -> "alice-smith"
 *   "John<john@x.com>"       -> "john-john@x.com"
 */
export function normalizeIdentity(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(UNSAFE_IDENTITY_CHARS, '-')
    .replace(COLLAPSE_DASHES, '-')
    .replace(TRIM_DASHES, '');
}

/**
 * Normalize a repository path (absolute filesystem path) into a stable
 * storage-key-safe identifier.
 *
 * - Backslashes converted to forward slashes.
 * - Trailing slashes removed.
 * - Lowercased.
 * - Unsafe characters replaced with `-`; `/` is preserved.
 * - Consecutive dashes collapsed, leading/trailing dashes removed.
 *
 * Example:
 *   "/home/user/My Project" -> "/home/user/my-project"
 *   "C:\\Users\\proj"       -> "c:/users/proj"
 */
export function normalizeRepoId(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
    .replace(UNSAFE_REPO_CHARS, '-')
    .replace(COLLAPSE_DASHES, '-')
    .replace(TRIM_DASHES, '');
}

/** Validate that a normalized identity is non-empty and contains no colons. */
export function isValidNormalizedIdentity(value: string): boolean {
  return value.length > 0 && !/[:]/.test(value);
}

/** Validate that a normalized repo id is non-empty and contains no colons. */
export function isValidNormalizedRepoId(value: string): boolean {
  return value.length > 0 && !/[:]/.test(value);
}
