/**
 * Developer Personalization — preference commands and onboarding.
 *
 * Stage 4: registers OpenCode slash commands for managing developer
 * personalization profiles:
 *   - /preferences setup   — interactive onboarding (create global profile)
 *   - /preferences show    — display effective profile (global + repo overrides)
 *   - /preferences update  — update selected preferences (global or repo-specific)
 *   - /preferences learn   — infer preferences from Git, repo, session & GitHub MCP
 *   - /preferences github  — inspect or register GitHub MCP integration
 *   - /preferences reset   — reset global profile or repo overrides (with confirmation)
 *
 * Commands are registered programmatically via the verified
 * `context.command.transform` API so they ship with the npm plugin.
 * All profile data is persisted locally through Stage 1 storage — never
 * written into the shared repository.
 *
 * Results are sent back to the session via `context.session.prompt` with
 * `delivery: "steer"` and `resume: false`, so they appear in the session context without
 * triggering an AI response.
 */

import type { Context } from '@opencode/plugin/promise/plugin';
import type { StorageDomain } from '@opencode/plugin/promise/storage';
import type { CommandDefinition, CommandInvocation } from '@opencode/plugin/promise/command';
import type { Registration } from '@opencode/plugin/promise/registration';

import type { DeveloperProfile, ProfileInput } from '../profile/schema.js';
import {
  createProfile,
  updateProfile,
  readProfile,
  readRepoOverrides,
  resolveEffectiveProfile,
  resetProfile,
} from '../profile/storage.js';
import { PLUGIN_NAMESPACE } from '../profile/schema.js';
import {
  clearManualIdentity,
  isValidNormalizedIdentity,
  normalizeIdentity,
  resolveDeveloperIdentity,
  resolveRepositoryIdentity,
  setManualIdentity,
} from '../identity/index.js';
import { learnPreferences } from '../learning/index.js';
import {
  discoverGitHubMcp,
  readGitHubSignals,
  registerGitHubMcpServer,
} from '../github/index.js';

/**
 * Pending onboarding form persisted in Stage 1 storage while the user fills
 * in the native OpenCode form. The form ID is the correlation key between the
 * `form.replied` / `form.cancelled` events and the developer being onboarded.
 */
interface PendingOnboardingForm {
  readonly formId: string;
  readonly developerId: string;
  readonly sessionID: string;
  /** Epoch milliseconds when the pending form was created. */
  readonly createdAt: number;
}

/** How long an unanswered onboarding form is retained before expiry. */
const ONBOARDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Questions asked during `/preferences setup`, in order. */
const ONBOARDING_QUESTIONS: Array<{
  readonly key: string;
  readonly label: string;
  readonly prompt: string;
  readonly validate?: (value: string) => string | null;
  readonly defaultValue: string;
}> = [
    {
      key: 'language',
      label: 'Language',
      prompt: 'What is your preferred communication language? (e.g. en, es, de)',
      defaultValue: 'en',
    },
    {
      key: 'explanationDepth',
      label: 'Explanation depth',
      prompt: 'What explanation depth do you prefer? (brief, medium, detailed)',
      defaultValue: 'medium',
      validate: (value) => {
        const v = value.trim().toLowerCase();
        if (v === 'brief' || v === 'medium' || v === 'detailed') return null;
        return 'Please choose: brief, medium, or detailed.';
      },
    },
    {
      key: 'tone',
      label: 'Tone',
      prompt: 'What tone do you prefer? (professional, friendly, direct)',
      defaultValue: 'professional',
    },
    {
      key: 'codingConventions',
      label: 'Coding conventions',
      prompt: 'What coding conventions do you follow? (comma-separated, or leave blank)',
      defaultValue: '',
    },
    {
      key: 'commentStyle',
      label: 'Comment style',
      prompt: 'What is your preferred comment style? (or leave blank)',
      defaultValue: '',
    },
    {
      key: 'documentationStyle',
      label: 'Documentation style',
      prompt: 'What is your preferred documentation style? (or leave blank)',
      defaultValue: '',
    },
    {
      key: 'commitMessageStyle',
      label: 'Commit message style',
      prompt: 'What is your preferred commit message style? (or leave blank)',
      defaultValue: '',
    },
    {
      key: 'prWritingStyle',
      label: 'PR writing style',
      prompt: 'What is your preferred PR writing style? (or leave blank)',
      defaultValue: '',
    },
  ];

const ONBOARDING_KEY_PREFIX = `${PLUGIN_NAMESPACE}:onboarding-form:`;

/** Metadata marker written into the native form so replies can be identified. */
const ONBOARDING_FORM_PURPOSE = 'developer-personalization-setup';

/** Options for the explanation-depth select field. */
const EXPLANATION_DEPTH_OPTIONS = [
  { value: 'brief', label: 'Brief' },
  { value: 'medium', label: 'Medium' },
  { value: 'detailed', label: 'Detailed' },
];

/** Input type of `context.session.form.create` (verified SDK type). */
type SessionFormCreateInput = Parameters<Context['session']['form']['create']>[0];

/** A single form field accepted by `session.form.create`. */
type SessionFormField = SessionFormCreateInput['fields'][number];

/** Answer payload emitted by the `form.replied` event. */
type FormReplyAnswer = Record<string, string | number | boolean | readonly string[]>;


/** Generate a unique form ID so pending state can be persisted before form creation. */
function makeFormId(): string {
  return `frm_dp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Send a message back to the session context (visible to the user). */
async function reply(context: Context, sessionID: string, text: string): Promise<void> {
  await context.session.prompt({
    sessionID,
    text,
    delivery: 'steer',
    resume: false,
  });
}

/** Strip the command prefix from the invocation prompt text. */
function extractArgs(promptText: string, commandName: string): string {
  const prefix = `/${commandName}`;
  const rest = promptText.startsWith(prefix) ? promptText.slice(prefix.length) : promptText;
  return rest.trim();
}

/** Parse key=value pairs from a space-separated string.
 *
 * Supports multi-word values: `tone=friendly and helpful language=en`
 * yields `{ tone: 'friendly and helpful', language: 'en' }`.
 * Tokens without `=` that follow a key are treated as value continuations.
 */
function parseKeyValues(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tokens = text.split(/\s+/);
  let currentKey: string | null = null;
  let currentValue: string[] = [];

  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq > 0) {
      // Save the previous key-value pair, if any.
      if (currentKey !== null) {
        result[currentKey] = currentValue.join(' ');
      }
      currentKey = token.slice(0, eq);
      currentValue = [token.slice(eq + 1)];
    } else if (currentKey !== null) {
      // Continuation of the current value.
      currentValue.push(token);
    }
    // Tokens without '=' and no active key are ignored.
  }
  if (currentKey !== null) {
    result[currentKey] = currentValue.join(' ');
  }

  return result;
}

/** Resolve developer ID and repo ID for the current invocation. */
async function resolveIds(
  context: Context,
  invocation: CommandInvocation,
): Promise<{ developerId: string; repoId: string }> {
  const identity = await resolveDeveloperIdentity(context, {
    cwd: context.location.project.directory,
  });
  const repo = resolveRepositoryIdentity(context);
  return { developerId: identity.developerId, repoId: repo.repoId };
}

/** Read the pending onboarding form record for a form ID, if any. */
async function readPendingOnboardingForm(
  storage: StorageDomain,
  formId: string,
): Promise<PendingOnboardingForm | null> {
  const key = `${ONBOARDING_KEY_PREFIX}${formId}`;
  const raw = await storage.get(key);
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.formId !== 'string' ||
    typeof obj.developerId !== 'string' ||
    typeof obj.sessionID !== 'string' ||
    typeof obj.createdAt !== 'number'
  ) {
    return null;
  }
  // Expire unanswered forms after TTL.
  if (Date.now() - obj.createdAt > ONBOARDING_TTL_MS) {
    await storage.remove(key);
    return null;
  }
  return {
    formId: obj.formId,
    developerId: obj.developerId,
    sessionID: obj.sessionID,
    createdAt: obj.createdAt,
  };
}

/** Write the pending onboarding form record. */
async function writePendingOnboardingForm(
  storage: StorageDomain,
  state: PendingOnboardingForm,
): Promise<void> {
  const key = `${ONBOARDING_KEY_PREFIX}${state.formId}`;
  await storage.set(key, state as unknown as Parameters<StorageDomain['set']>[1]);
}

/** Clear the pending onboarding form record. */
async function clearPendingOnboardingForm(
  storage: StorageDomain,
  formId: string,
): Promise<void> {
  await storage.remove(`${ONBOARDING_KEY_PREFIX}${formId}`);
}

/** Remove any expired or malformed pending onboarding form records from storage. */
async function pruneExpiredOnboardingForms(storage: StorageDomain): Promise<number> {
  let removed = 0;
  try {
    const scan = await storage.scan({ prefix: ONBOARDING_KEY_PREFIX });
    const now = Date.now();
    for (const entry of scan.entries) {
      const val = entry.value as Record<string, unknown> | null | undefined;
      const isInvalid = !val || typeof val !== 'object' || typeof val.createdAt !== 'number';
      const isExpired = !isInvalid && now - (val.createdAt as number) > ONBOARDING_TTL_MS;
      if (isInvalid || isExpired) {
        await storage.remove(entry.key);
        removed++;
      }
    }
  } catch {
    // Storage scan failures should never block onboarding.
  }
  return removed;
}

/** Metadata key for optional manual developer identity on the onboarding form. */
const MANUAL_IDENTITY_KEY = 'developerId';

/**
 * Validate onboarding answers against question validators.
 * Returns the first error message, or null when all answers are valid.
 */
function validateOnboardingAnswers(answers: Record<string, string>): string | null {
  for (const question of ONBOARDING_QUESTIONS) {
    if (!question.validate) continue;
    const raw = answers[question.key];
    if (raw === undefined || raw.trim() === '') continue;
    const error = question.validate(raw);
    if (error) {
      return `${question.label}: ${error}`;
    }
  }
  return null;
}

/** Build the native OpenCode form fields for onboarding. */
function onboardingFormFields(
  options: {
    readonly existingProfile?: DeveloperProfile | null;
    readonly includeManualIdentity?: boolean;
    readonly currentManualIdentity?: string;
  } = {},
): SessionFormCreateInput['fields'] {
  const { existingProfile, includeManualIdentity = false, currentManualIdentity = '' } = options;
  const fields: SessionFormField[] = [];

  if (includeManualIdentity) {
    fields.push({
      key: MANUAL_IDENTITY_KEY,
      title: 'Developer identity',
      description: 'Manual developer identity (used when Git identity is unavailable, e.g. alice@example.com)',
      required: false,
      type: 'string',
      default: currentManualIdentity,
    });
  }

  for (const question of ONBOARDING_QUESTIONS) {
    let defaultValue = question.defaultValue;
    if (existingProfile) {
      const existingVal = existingProfile[question.key as keyof DeveloperProfile];
      if (Array.isArray(existingVal)) {
        defaultValue = existingVal.join(', ');
      } else if (typeof existingVal === 'string') {
        defaultValue = existingVal;
      }
    }

    if (question.key === 'explanationDepth') {
      fields.push({
        key: question.key,
        title: question.label,
        description: question.prompt,
        required: false,
        type: 'string',
        options: EXPLANATION_DEPTH_OPTIONS,
        default: defaultValue,
      });
    } else {
      fields.push({
        key: question.key,
        title: question.label,
        description: question.prompt,
        required: false,
        type: 'string',
        default: defaultValue,
      });
    }
  }
  // `fields` is a non-empty tuple in the SDK type; the built array always
  // contains all onboarding questions, but TypeScript cannot prove that.
  return fields as unknown as SessionFormCreateInput['fields'];
}

/** Build a human-readable summary of a profile. */
function formatProfile(profile: DeveloperProfile, label: string): string {
  const lines = [
    `## ${label}`,
    `- Developer: ${profile.developerId}`,
    `- Language: ${profile.language}`,
    `- Explanation depth: ${profile.explanationDepth}`,
    `- Tone: ${profile.tone}`,
    `- Coding conventions: ${profile.codingConventions.length ? profile.codingConventions.join('; ') : 'none specified'}`,
    `- Comment style: ${profile.commentStyle || 'none specified'}`,
    `- Documentation style: ${profile.documentationStyle || 'none specified'}`,
    `- Commit message style: ${profile.commitMessageStyle || 'none specified'}`,
    `- PR writing style: ${profile.prWritingStyle || 'none specified'}`,
    `- Source: ${profile.source}`,
    `- Schema version: ${profile.schemaVersion}`,
    `- Updated: ${profile.updatedAt}`,
    '',
  ];
  return lines.join('\n');
}

/** Build the message shown after the setup form is opened. */
function setupFormOpened(developerId: string): string {
  return [
    `## Developer Personalization — Setup`,
    `Developer identity: ${developerId}`,
    '',
    'A setup form has been opened. Fill it in and submit to save your profile.',
    'Defaults are pre-filled — leave a field blank to use the default.',
    '',
    'The form covers language, explanation depth, tone, coding conventions, comment style,',
    'documentation style, commit message style and PR writing style.',
    '',
    'Submit the form to save; cancel it to leave your profile unchanged.',
  ].join('\n');
}

/** Build the message shown when the setup form is cancelled. */
function setupFormCancelled(): string {
  return [
    '## Setup cancelled',
    '',
    'No profile was saved. Run `/preferences setup` to try again.',
  ].join('\n');
}

/** Build the setup completion message. */
function setupComplete(profile: DeveloperProfile): string {
  const lines = [
    '## Setup complete ✅',
    `Your developer personalization profile has been saved for ${profile.developerId}.`,
    '',
    'Use `/preferences show` to view your profile.',
    'Use `/preferences update` to change individual preferences.',
    'Use `/preferences reset` to clear your profile.',
    '',
    'These preferences will be injected into every AI request as context.',
    'They never override mandatory repository standards.',
  ];
  return lines.join('\n');
}

/** Convert onboarding answers into a ProfileInput. */
function answersToProfileInput(answers: Record<string, string>): ProfileInput {
  const input: ProfileInput = {};
  const language = (answers.language ?? '').trim();
  if (language) input.language = language;
  const depth = (answers.explanationDepth ?? '').trim().toLowerCase();
  if (depth === 'brief' || depth === 'medium' || depth === 'detailed') {
    input.explanationDepth = depth;
  }
  const tone = (answers.tone ?? '').trim();
  if (tone) input.tone = tone;
  if (answers.codingConventions) {
    input.codingConventions = answers.codingConventions
      .split(',')
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
  }
  const commentStyle = (answers.commentStyle ?? '').trim();
  if (commentStyle) input.commentStyle = commentStyle;
  const documentationStyle = (answers.documentationStyle ?? '').trim();
  if (documentationStyle) input.documentationStyle = documentationStyle;
  const commitMessageStyle = (answers.commitMessageStyle ?? '').trim();
  if (commitMessageStyle) input.commitMessageStyle = commitMessageStyle;
  const prWritingStyle = (answers.prWritingStyle ?? '').trim();
  if (prWritingStyle) input.prWritingStyle = prWritingStyle;
  return input;
}

/** /preferences setup — interactive onboarding (or editing) through a native form. */
async function handleSetup(context: Context, invocation: CommandInvocation): Promise<void> {
  const identity = await resolveDeveloperIdentity(context, {
    cwd: context.location.project.directory,
  });
  const developerId = identity.developerId;
  const existing = await readProfile(context.storage, developerId);
  const includeManualIdentity = identity.source === 'fallback' || identity.source === 'manual';
  const currentManualIdentity = identity.source === 'manual' ? identity.developerId : '';

  if (!context.session.form || typeof context.session.form.create !== 'function') {
    await reply(
      context,
      invocation.sessionID,
      `## Setup unavailable\n\n` +
      'This OpenCode version does not expose the native form API required for interactive setup.\n\n' +
      'You can still configure preferences with:\n' +
      '`/preferences update language=en explanationDepth=medium tone=professional ...`',
    );
    return;
  }

  await pruneExpiredOnboardingForms(context.storage);

  // Persist the pending form record BEFORE creating the form so an immediate
  // `form.replied` / `form.cancelled` event cannot race ahead of storage write.
  const preFormId = makeFormId();
  const createdAt = Date.now();
  await writePendingOnboardingForm(context.storage, {
    formId: preFormId,
    developerId,
    sessionID: invocation.sessionID,
    createdAt,
  });

  let form: Awaited<ReturnType<Context['session']['form']['create']>>;
  try {
    form = await context.session.form.create({
      id: preFormId,
      sessionID: invocation.sessionID,
      title: 'Developer Personalization — Setup',
      metadata: {
        purpose: ONBOARDING_FORM_PURPOSE,
        developerId,
      },
      fields: onboardingFormFields({
        existingProfile: existing,
        includeManualIdentity,
        currentManualIdentity,
      }),
    });
  } catch (err) {
    await clearPendingOnboardingForm(context.storage, preFormId);
    const message = err instanceof Error ? err.message : String(err);
    await reply(
      context,
      invocation.sessionID,
      `## Setup failed\n\nCould not open the setup form: ${message}\n\n` +
      'You can still configure preferences with:\n' +
      '`/preferences update language=en explanationDepth=medium tone=professional ...`',
    );
    return;
  }

  // If the host assigned a different form ID than requested, re-key the record.
  if (form.id !== preFormId) {
    await writePendingOnboardingForm(context.storage, {
      formId: form.id,
      developerId,
      sessionID: invocation.sessionID,
      createdAt,
    });
    await clearPendingOnboardingForm(context.storage, preFormId);
  }

  await reply(context, invocation.sessionID, setupFormOpened(developerId));
}

/** Normalize the raw form answer into the string map used by the profile builder. */
function formAnswerToAnswers(answer: FormReplyAnswer): Record<string, string> {
  const answers: Record<string, string> = {};
  const manualRaw = answer[MANUAL_IDENTITY_KEY];
  if (typeof manualRaw === 'string') {
    answers[MANUAL_IDENTITY_KEY] = manualRaw;
  }
  for (const question of ONBOARDING_QUESTIONS) {
    const value = answer[question.key];
    if (value === undefined || value === null) continue;
    answers[question.key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return answers;
}

/** Persist the profile from a completed form and acknowledge the user. */
async function completeOnboardingFromForm(
  context: Context,
  pending: PendingOnboardingForm,
  answer: FormReplyAnswer,
): Promise<void> {
  const answers = formAnswerToAnswers(answer);
  const validationError = validateOnboardingAnswers(answers);
  if (validationError) {
    await clearPendingOnboardingForm(context.storage, pending.formId);
    await reply(
      context,
      pending.sessionID,
      `Invalid setup values: ${validationError}\n\nPlease run \`/preferences setup\` again.`,
    );
    return;
  }

  let targetDeveloperId = pending.developerId;
  const rawManualId = (answers[MANUAL_IDENTITY_KEY] ?? '').trim();
  if (rawManualId) {
    const normalizedManualId = normalizeIdentity(rawManualId);
    if (!isValidNormalizedIdentity(normalizedManualId)) {
      await clearPendingOnboardingForm(context.storage, pending.formId);
      await reply(
        context,
        pending.sessionID,
        `Invalid developer identity "${rawManualId}". Please run \`/preferences setup\` again.`,
      );
      return;
    }
    await setManualIdentity(context, normalizedManualId);
    targetDeveloperId = normalizedManualId;
  }

  const input = answersToProfileInput(answers);
  try {
    const profile = (await updateProfile(
      context.storage,
      targetDeveloperId,
      input,
    )) as DeveloperProfile;
    await clearPendingOnboardingForm(context.storage, pending.formId);
    await reply(context, pending.sessionID, setupComplete(profile));
  } catch (err) {
    await clearPendingOnboardingForm(context.storage, pending.formId);
    const message = err instanceof Error ? err.message : String(err);
    await reply(
      context,
      pending.sessionID,
      `Failed to save profile: ${message}\n\nPlease try again with /preferences setup.`,
    );
  }
}

/**
 * Subscribe to native form events and complete onboarding when the setup form
 * is submitted or cancelled.
 *
 * This is the supported multi-turn interaction pattern: the command opens a
 * form and returns; the user's answers arrive later as a `form.replied` event.
 * Pending form records live in OpenCode storage keyed by form ID, so no
 * module-level mutable state is used and the flow survives restarts.
 */
async function registerOnboardingFormHandler(context: Context): Promise<Registration> {
  const controller = new AbortController();

  const task = (async () => {
    try {
      for await (const event of context.event.subscribe({
        types: ['form.replied', 'form.cancelled'],
        signal: controller.signal,
      })) {
        if (event.type === 'form.replied') {
          const pending = await readPendingOnboardingForm(context.storage, event.data.id);
          if (!pending) continue; // Not one of our forms (or already handled).
          // Claim immediately before creating the profile to prevent duplicate submissions.
          await clearPendingOnboardingForm(context.storage, event.data.id);
          await completeOnboardingFromForm(context, pending, event.data.answer);
        } else if (event.type === 'form.cancelled') {
          const pending = await readPendingOnboardingForm(context.storage, event.data.id);
          if (!pending) continue;
          await clearPendingOnboardingForm(context.storage, event.data.id);
          await reply(context, pending.sessionID, setupFormCancelled());
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error(`[${PLUGIN_NAMESPACE}] onboarding form handler stopped:`, err);
      }
    }
  })();

  return {
    dispose: async () => {
      controller.abort();
      await task.catch(() => undefined);
    },
  };
}

/** Value-equality check that handles readonly string arrays cleanly. */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
  }
  return a === b;
}

/** Format a single override value for `/preferences show`. */
function formatOverrideValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length ? value.join('; ') : 'none specified';
  }
  return String(value);
}

/** /preferences show — display the effective profile. */
async function handleShow(context: Context, invocation: CommandInvocation): Promise<void> {
  const { developerId, repoId } = await resolveIds(context, invocation);

  const globalProfile = await readProfile(context.storage, developerId);
  const repoOverride = await readRepoOverrides(context.storage, developerId, repoId);
  const effective = await resolveEffectiveProfile(context.storage, developerId, repoId);

  const lines: string[] = [
    `## Developer Personalization — Effective Profile`,
    `- Repository: ${repoId}`,
    `- Developer: ${developerId}`,
    '',
  ];

  if (!globalProfile && !repoOverride) {
    lines.push(
      'No personalization profile found.',
      '',
      'Run `/preferences setup` to create your profile.',
    );
    await reply(context, invocation.sessionID, lines.join('\n'));
    return;
  }

  if (globalProfile) {
    lines.push('### Global preferences', formatProfile(globalProfile, 'Global').trim(), '');
  } else {
    lines.push('### Global preferences', '(none — using defaults)', '');
  }

  if (repoOverride) {
    const overrideFields: string[] = [];
    const fields: Array<keyof DeveloperProfile> = [
      'language', 'explanationDepth', 'tone', 'codingConventions', 'commentStyle',
      'documentationStyle', 'commitMessageStyle', 'prWritingStyle', 'source',
    ];
    for (const field of fields) {
      const repoVal = repoOverride[field];
      const globalVal = globalProfile?.[field];
      if (repoVal !== undefined && !valuesEqual(repoVal, globalVal)) {
        overrideFields.push(`- ${field}: ${formatOverrideValue(repoVal)}`);
      }
    }
    lines.push(
      '### Repository overrides',
      ...(overrideFields.length > 0 ? overrideFields : ['(none)']),
      '',
    );
  } else {
    lines.push('### Repository overrides', '(none)', '');
  }

  lines.push('### Effective profile (applied to AI requests)', formatProfile(effective, 'Effective').trim());

  await reply(context, invocation.sessionID, lines.join('\n'));
}

/** /preferences update — update selected preferences (or manual identity). */
async function handleUpdate(context: Context, invocation: CommandInvocation): Promise<void> {
  const args = extractArgs(invocation.prompt.text, 'preferences update');
  const kv = parseKeyValues(args);

  const allowedKeys = new Set([
    'language', 'explanationDepth', 'tone', 'codingConventions', 'commentStyle',
    'documentationStyle', 'commitMessageStyle', 'prWritingStyle',
  ]);

  const updates: ProfileInput = {};
  let useRepo = false;
  let identityChanged: string | null = null;
  let identityCleared = false;

  for (const [key, value] of Object.entries(kv)) {
    if (key === 'repo') {
      useRepo = value.toLowerCase() === 'true' || value === '1';
      continue;
    }
    if (key === 'identity') {
      const trimmed = value.trim();
      if (trimmed.toLowerCase() === 'clear' || trimmed.toLowerCase() === 'reset') {
        await clearManualIdentity(context);
        identityCleared = true;
      } else {
        const normalized = normalizeIdentity(trimmed);
        if (!isValidNormalizedIdentity(normalized)) {
          await reply(
            context,
            invocation.sessionID,
            `Invalid developer identity: "${value}".`,
          );
          return;
        }
        await setManualIdentity(context, normalized);
        identityChanged = normalized;
      }
      continue;
    }
    if (!allowedKeys.has(key)) {
      await reply(
        context,
        invocation.sessionID,
        `Unknown preference: ${key}\n\nAllowed: ${Array.from(allowedKeys).join(', ')}, identity`,
      );
      return;
    }
    if (key === 'codingConventions') {
      updates.codingConventions = value.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
    } else if (key === 'explanationDepth') {
      const depth = value.trim().toLowerCase();
      if (depth !== 'brief' && depth !== 'medium' && depth !== 'detailed') {
        await reply(
          context,
          invocation.sessionID,
          `Invalid explanation depth: "${value}". Must be: brief, medium, or detailed.`,
        );
        return;
      }
      updates.explanationDepth = depth;
    } else {
      (updates as Record<string, string>)[key] = value;
    }
  }

  const { developerId, repoId } = await resolveIds(context, invocation);
  const updateCount = Object.keys(updates).length;

  if (updateCount === 0 && !identityChanged && !identityCleared) {
    await reply(
      context,
      invocation.sessionID,
      'No preferences specified.\n\n' +
      'Usage: /preferences update language=en tone=friendly [repo=true]\n\n' +
      'Allowed: language, explanationDepth, tone, codingConventions, commentStyle, ' +
      'documentationStyle, commitMessageStyle, prWritingStyle, identity\n' +
      'Add `repo=true` to update repository-specific overrides instead of the global profile.',
    );
    return;
  }

  const messages: string[] = [];
  if (identityChanged) {
    messages.push(`Set manual developer identity to ${identityChanged} (resolved identity: ${developerId}).`);
  } else if (identityCleared) {
    messages.push(`Cleared manual developer identity (resolved identity: ${developerId}).`);
  }

  if (updateCount > 0) {
    try {
      await updateProfile(context.storage, developerId, updates, useRepo ? repoId : undefined);
      const scope = useRepo ? `repository ${repoId}` : 'global profile';
      messages.push(
        `Updated ${updateCount} preference(s) in ${scope} for ${developerId}.\n\n` +
        'Changes take effect on the next AI request — no restart needed.',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await reply(
        context,
        invocation.sessionID,
        `Failed to update preferences: ${message}`,
      );
      return;
    }
  }

  await reply(context, invocation.sessionID, messages.join('\n\n'));
}

/** /preferences learn — infer preferences from Git, repo conventions, session & GitHub MCP. */
async function handleLearn(context: Context, invocation: CommandInvocation): Promise<void> {
  const args = extractArgs(invocation.prompt.text, 'preferences learn');
  const kv = parseKeyValues(args);
  const tokens = new Set(args.toLowerCase().split(/\s+/).filter(Boolean));

  const preview = kv.preview === 'true' || kv.preview === '1' || kv.dryRun === 'true' || tokens.has('preview');
  const repo = kv.repo === 'true' || kv.repo === '1' || tokens.has('repo');
  const overwrite = kv.overwrite === 'true' || kv.overwrite === '1' || tokens.has('overwrite');

  const report = await learnPreferences(context, { preview, repo, overwrite });

  const lines: string[] = [
    `## Developer Personalization — Learn (${report.scope})`,
    `- Developer: ${report.developerId}`,
    `- Repository: ${report.repoId}`,
    '',
    '### Evidence analyzed',
    ...report.evidence.map((item) => `- ${item}`),
    '',
  ];

  const formatFieldList = (input: ProfileInput): string[] => {
    const entries: string[] = [];
    if (input.language) entries.push(`- language: ${input.language}`);
    if (input.explanationDepth) entries.push(`- explanationDepth: ${input.explanationDepth}`);
    if (input.tone) entries.push(`- tone: ${input.tone}`);
    if (input.codingConventions?.length) {
      entries.push(`- codingConventions: ${input.codingConventions.join('; ')}`);
    }
    if (input.commentStyle) entries.push(`- commentStyle: ${input.commentStyle}`);
    if (input.documentationStyle) entries.push(`- documentationStyle: ${input.documentationStyle}`);
    if (input.commitMessageStyle) entries.push(`- commitMessageStyle: ${input.commitMessageStyle}`);
    if (input.prWritingStyle) entries.push(`- prWritingStyle: ${input.prWritingStyle}`);
    return entries;
  };

  const inferredLines = formatFieldList(report.inferred);
  lines.push(
    '### Inferred preferences',
    ...(inferredLines.length > 0 ? inferredLines : ['- (no strong conventions detected yet)']),
    '',
  );

  const appliedLines = formatFieldList(report.appliedUpdates);
  if (report.preview) {
    lines.push(
      '### Preview only (no changes saved)',
      'Run `/preferences learn` without `preview=true` to save these preferences.',
    );
  } else if (appliedLines.length > 0) {
    lines.push(
      `### Saved to ${report.scope === 'repo' ? `repository ${report.repoId}` : 'global profile'}`,
      ...appliedLines,
    );
  } else {
    lines.push('### Saved changes', 'No fields updated (existing manual preferences were preserved; pass `overwrite=true` to replace them).');
  }

  if (report.skippedFields.length > 0) {
    lines.push('', `Preserved existing manual fields: ${report.skippedFields.join(', ')}`);
  }

  await reply(context, invocation.sessionID, lines.join('\n'));
}

/** /preferences github — inspect or register GitHub MCP integration. */
async function handleGitHub(context: Context, invocation: CommandInvocation): Promise<void> {
  const args = extractArgs(invocation.prompt.text, 'preferences github');
  const { subcommand, args: subArgs } = parseSubcommand(args);
  const kv = parseKeyValues(subArgs);

  if (subcommand === 'connect' || subcommand === 'register') {
    const mode = kv.mode === 'local' ? 'local' : 'remote';
    try {
      await registerGitHubMcpServer(context, { mode });
      const status = await discoverGitHubMcp(context);
      await reply(
        context,
        invocation.sessionID,
        `## GitHub MCP — Registered (${mode})\n\n` +
        `- Server: ${status.serverName ?? 'github'}\n` +
        `- Status: ${status.status ?? 'pending'}\n` +
        (status.repoSlug ? `- Repository: ${status.repoSlug}\n` : '') +
        `\nIf status is \`needs_auth\`, authenticate via \`opencode mcp\` or your GitHub credentials.`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await reply(
        context,
        invocation.sessionID,
        `Failed to register GitHub MCP server: ${message}`,
      );
    }
    return;
  }

  const { developerId, repoId } = await resolveIds(context, invocation);
  const status = await discoverGitHubMcp(context);
  const signals = await readGitHubSignals(context.storage, developerId, repoId);

  const lines = [
    '## Developer Personalization — GitHub MCP',
    `- GitHub remote: ${status.repoSlug ?? '(not detected)'}`,
    `- MCP configured: ${status.configured ? `yes (${status.serverName})` : 'no'}`,
    `- MCP status: ${status.status ?? 'not configured'}`,
    `- GitHub MCP tools: ${status.tools.length > 0 ? status.tools.join(', ') : '(none)'}`,
  ];
  if (status.error) {
    lines.push(`- Error: ${status.error}`);
  }
  if (signals) {
    lines.push(
      '',
      '### Observed GitHub MCP signals',
      `- PR calls observed: ${signals.observedPrCount}`,
      `- Commit calls observed: ${signals.observedCommitCount}`,
      ...(signals.prWritingStyle ? [`- Inferred PR style: ${signals.prWritingStyle}`] : []),
      ...(signals.commitMessageStyle ? [`- Inferred commit style: ${signals.commitMessageStyle}`] : []),
    );
  }
  if (!status.configured) {
    lines.push(
      '',
      'Run `/preferences github connect` to register the remote GitHub MCP server (or `/preferences github connect mode=local` for local `@modelcontextprotocol/server-github`).',
    );
  }

  await reply(context, invocation.sessionID, lines.join('\n'));
}

/** /preferences reset — reset global profile or repo overrides. */
async function handleReset(context: Context, invocation: CommandInvocation): Promise<void> {
  const { developerId, repoId } = await resolveIds(context, invocation);
  const args = extractArgs(invocation.prompt.text, 'preferences reset');
  const kv = parseKeyValues(args);

  const scope = kv.scope ?? 'global';
  const confirm = kv.confirm === 'true' || kv.confirm === '1';

  if (!confirm) {
    const target = scope === 'repo' ? `repository overrides for ${repoId}` : 'global profile';
    await reply(
      context,
      invocation.sessionID,
      `## Reset confirmation\n\n` +
      `This will delete the ${target} for ${developerId}.\n\n` +
      `To confirm, run:\n` +
      `/preferences reset scope=${scope} confirm=true\n\n` +
      `This action cannot be undone.`,
    );
    return;
  }

  const repoTarget = scope === 'repo' ? repoId : undefined;
  const removed = await resetProfile(context.storage, developerId, repoTarget);

  if (!removed) {
    const target = scope === 'repo' ? 'repository overrides' : 'global profile';
    await reply(
      context,
      invocation.sessionID,
      `No ${target} found for ${developerId} — nothing to reset.`,
    );
    return;
  }

  const target = scope === 'repo' ? `repository overrides for ${repoId}` : 'global profile';
  await reply(
    context,
    invocation.sessionID,
    `Reset ${target} for ${developerId}.\n\n` +
    'Defaults will be used on subsequent AI requests.',
  );
}

/** Command handler wrapper: binds context to a (context, invocation) handler. */
type CommandHandler = (context: Context, invocation: CommandInvocation) => Promise<void>;
function withContext(handler: CommandHandler, context: Context): (input: CommandInvocation) => Promise<void> {
  return (input) => handler(context, input);
}

/** Parse the subcommand and remaining args from invocation prompt text. */
function parseSubcommand(text: string): { subcommand: string; args: string } {
  const trimmed = text.trim();
  const space = trimmed.indexOf(' ');
  if (space === -1) {
    return { subcommand: trimmed.toLowerCase(), args: '' };
  }
  return { subcommand: trimmed.slice(0, space).toLowerCase(), args: trimmed.slice(space + 1).trim() };
}

/** Single preference command that dispatches to subcommand handlers. */
async function handlePreferencesCommand(
  context: Context,
  invocation: CommandInvocation,
): Promise<void> {
  // Strip the /preferences command prefix, then parse the subcommand.
  const text = invocation.prompt.text;
  const prefix = '/preferences';
  const rest = text.startsWith(prefix) ? text.slice(prefix.length).trim() : text;
  const { subcommand, args } = parseSubcommand(rest);

  // Replace prompt.text with remaining args so subcommand handlers can use extractArgs
  const invocationWithArgs: CommandInvocation = {
    ...invocation,
    prompt: { ...invocation.prompt, text: args },
  };

  switch (subcommand) {
    case 'setup':
      return handleSetup(context, invocationWithArgs);
    case 'show':
      return handleShow(context, invocationWithArgs);
    case 'update':
      return handleUpdate(context, invocationWithArgs);
    case 'learn':
      return handleLearn(context, invocationWithArgs);
    case 'github':
      return handleGitHub(context, invocationWithArgs);
    case 'reset':
      return handleReset(context, invocationWithArgs);
    case '':
    case 'help':
    default:
      await reply(
        context,
        invocation.sessionID,
        `## Developer Personalization — Commands\n\n` +
        `Available subcommands:\n` +
        `- /preferences setup — interactive onboarding (or edit existing profile)\n` +
        `- /preferences show — display your effective profile\n` +
        `- /preferences update <key>=<value> [...] — update preferences\n` +
        `- /preferences learn [preview=true] [repo=true] [overwrite=true] — infer preferences from Git, repo, session & GitHub MCP\n` +
        `- /preferences github [connect] — inspect or register GitHub MCP integration\n` +
        `- /preferences reset scope=<global|repo> confirm=true — reset profile\n\n` +
        `Run /preferences setup to get started.`,
      );
  }
}

/**
 * Register all preference commands with OpenCode.
 *
 * Registers a single `preferences` command that dispatches to subcommands
 * based on the first word of the invocation text (e.g. `/preferences setup`).
 *
 * Returns an array of `Registration` objects. Call `dispose()` on each to
 * unregister the commands (e.g. during plugin teardown).
 */
export async function registerPreferencesCommands(
  context: Context,
): Promise<Registration[]> {
  const registrations: Registration[] = [];
  const reg = await context.command.transform((editor) => {
    editor.add({
      name: 'preferences',
      description: 'Developer personalization profile management',
      execute: withContext(handlePreferencesCommand, context),
    });
  });
  registrations.push(reg);

  // Multi-turn onboarding: the setup command opens a native OpenCode form and
  // returns immediately. Answers arrive later as form events, so the plugin
  // must keep a subscription alive for the lifetime of the plugin.
  registrations.push(await registerOnboardingFormHandler(context));

  return registrations;
}

/** @internal Test-only exports. Not part of the public plugin API. */
export {
  parseKeyValues,
  answersToProfileInput,
  formAnswerToAnswers,
  validateOnboardingAnswers,
  onboardingFormFields,
  readPendingOnboardingForm,
  writePendingOnboardingForm,
  clearPendingOnboardingForm,
  pruneExpiredOnboardingForms,
  registerOnboardingFormHandler,
  handlePreferencesCommand,
  type PendingOnboardingForm,
};
export { ONBOARDING_KEY_PREFIX, ONBOARDING_TTL_MS, ONBOARDING_FORM_PURPOSE };
export { handleSetup, handleShow, handleUpdate, handleLearn, handleGitHub };
