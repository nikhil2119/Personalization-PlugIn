/**
 * Developer Personalization — profile schema.
 *
 * Stage 1: defines the personalization profile shape, default values,
 * validation, and safe-read helpers.
 *
 * Identity detection, Git analysis, command/skill wiring and context
 * injection are intentionally deferred to later stages. This module knows
 * nothing about how a developer or repository is identified — it only
 * requires the identity strings to be supplied by the caller.
 */

export const PLUGIN_NAMESPACE = 'developer-personalization';
export const SCHEMA_VERSION = 1;

/** How a preference was established. */
export type PreferenceSource = 'manual' | 'inferred';

/** Desired explanation depth. */
export type ExplanationDepth = 'brief' | 'medium' | 'detailed';

/**
 * A complete developer personalization profile. Every field is JSON-safe
 * (strings, numbers, booleans, null, arrays or plain objects) so it can be
 * persisted verbatim through OpenCode's `context.storage` API.
 */
export interface DeveloperProfile {
  /** Developer identity (supplied externally; not detected in this stage). */
  readonly developerId: string;
  /** Communication language, e.g. "en", "es", "de". */
  readonly language: string;
  /** Desired explanation depth. */
  readonly explanationDepth: ExplanationDepth;
  /** Interaction tone, e.g. "professional", "friendly", "direct". */
  readonly tone: string;
  /** Coding conventions (free-form statements). */
  readonly codingConventions: readonly string[];
  /** Preferred comment style. */
  readonly commentStyle: string;
  /** Preferred documentation style. */
  readonly documentationStyle: string;
  /** Preferred commit message style. */
  readonly commitMessageStyle: string;
  /** Preferred PR writing style. */
  readonly prWritingStyle: string;
  /** How the preferences were established. */
  readonly source: PreferenceSource;
  /** Last update timestamp (ISO 8601). */
  readonly updatedAt: string;
  /** Profile schema version. */
  readonly schemaVersion: number;
}

/** Mutable input for creating or partially updating a profile. */
export interface ProfileInput {
  language?: string;
  explanationDepth?: ExplanationDepth;
  tone?: string;
  codingConventions?: string[];
  commentStyle?: string;
  documentationStyle?: string;
  commitMessageStyle?: string;
  prWritingStyle?: string;
  source?: PreferenceSource;
}

/** Repo-specific override input, scoped to one repository. */
export interface RepoOverrideInput extends ProfileInput {
  repoId: string;
}

/** Default values for a brand-new developer profile. */
export const DEFAULT_PROFILE: Omit<DeveloperProfile, 'developerId' | 'updatedAt'> = {
  language: 'en',
  explanationDepth: 'medium',
  tone: 'professional',
  codingConventions: [],
  commentStyle: '',
  documentationStyle: '',
  commitMessageStyle: '',
  prWritingStyle: '',
  source: 'manual',
  schemaVersion: SCHEMA_VERSION,
};

/** Current ISO 8601 timestamp. */
export const nowIso = (): string => new Date().toISOString();

/**
 * Build a full profile from an identity and optional partial input.
 * Useful for constructing defaults when no stored profile exists.
 */
export function buildProfile(developerId: string, input: ProfileInput = {}): DeveloperProfile {
  return {
    developerId,
    ...DEFAULT_PROFILE,
    ...input,
    updatedAt: nowIso(),
    schemaVersion: SCHEMA_VERSION,
  } as DeveloperProfile;
}

/**
 * Repository-specific override: only the fields explicitly overridden for one
 * repository, plus metadata. Stored as a partial so that `resolveEffectiveProfile`
 * overlays only the fields the developer actually set for that repo (defaults
 * are never clobbered by repo overrides).
 */
export interface RepoOverride {
  readonly developerId: string;
  readonly language?: string;
  readonly explanationDepth?: ExplanationDepth;
  readonly tone?: string;
  readonly codingConventions?: readonly string[];
  readonly commentStyle?: string;
  readonly documentationStyle?: string;
  readonly commitMessageStyle?: string;
  readonly prWritingStyle?: string;
  readonly source?: PreferenceSource;
  readonly updatedAt: string;
  readonly schemaVersion: number;
}

/** Build a repository override from an identity and the explicitly-set fields. */
export function buildRepoOverride(developerId: string, input: ProfileInput = {}): RepoOverride {
  return {
    developerId,
    ...input,
    updatedAt: nowIso(),
    schemaVersion: SCHEMA_VERSION,
  } as RepoOverride;
}

/** Known, user-settable profile fields (used to validate partial overrides). */
const OVERRIDE_FIELDS: Array<keyof RepoOverride> = [
  'language',
  'explanationDepth',
  'tone',
  'codingConventions',
  'commentStyle',
  'documentationStyle',
  'commitMessageStyle',
  'prWritingStyle',
  'source',
  'updatedAt',
  'schemaVersion',
];

/** Type guard: validate an arbitrary value as a RepoOverride (partial). */
export function isRepoOverride(value: unknown): value is RepoOverride {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const p = value as Record<string, unknown>;
  if (typeof p.developerId !== 'string') {
    return false;
  }
  const known = new Set(OVERRIDE_FIELDS);
  known.add('developerId');
  for (const key of Object.keys(p)) {
    if (!known.has(key as keyof RepoOverride)) {
      return false;
    }
  }
  if (p.language !== undefined && typeof p.language !== 'string') return false;
  if (p.explanationDepth !== undefined && !['brief', 'medium', 'detailed'].includes(p.explanationDepth as string)) {
    return false;
  }
  if (p.tone !== undefined && typeof p.tone !== 'string') return false;
  if (p.codingConventions !== undefined) {
    if (!Array.isArray(p.codingConventions) || !p.codingConventions.every((c) => typeof c === 'string')) {
      return false;
    }
  }
  for (const f of ['commentStyle', 'documentationStyle', 'commitMessageStyle', 'prWritingStyle', 'source', 'updatedAt']) {
    if (p[f] !== undefined && typeof p[f] !== 'string') return false;
  }
  if (p.schemaVersion !== undefined && typeof p.schemaVersion !== 'number') return false;
  return true;
}

/** Coerce a stored JSON value into a valid repo override, or null if missing/invalid. */
export function safeRepoOverride(value: unknown): RepoOverride | null {
  return isRepoOverride(value) ? value : null;
}

/** Type guard: validate an arbitrary value as a DeveloperProfile. */
export function isDeveloperProfile(value: unknown): value is DeveloperProfile {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const p = value as Record<string, unknown>;

  const requiredStringFields: Array<keyof DeveloperProfile> = [
    'developerId',
    'language',
    'tone',
    'commentStyle',
    'documentationStyle',
    'commitMessageStyle',
    'prWritingStyle',
    'source',
    'updatedAt',
  ];
  for (const field of requiredStringFields) {
    if (typeof p[field] !== 'string') {
      return false;
    }
  }

  if (!['brief', 'medium', 'detailed'].includes(p.explanationDepth as string)) {
    return false;
  }

  if (!Array.isArray(p.codingConventions) || !p.codingConventions.every((c) => typeof c === 'string')) {
    return false;
  }

  if (typeof p.schemaVersion !== 'number') {
    return false;
  }

  return true;
}

/**
 * Coerce a stored JSON value into a valid profile. Returns null when the
 * value is missing or invalid, so callers never have to throw on corrupt
 * storage entries.
 */
export function safeProfile(value: unknown): DeveloperProfile | null {
  return isDeveloperProfile(value) ? value : null;
}
