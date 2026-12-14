/**
 * Developer Personalization — history-based preference learning.
 *
 * Infers developer preferences from:
 *   1. Local Git commit history (commit message style)
 *   2. Repository config and source file conventions (indentation, quotes,
 *      semicolons, strict TypeScript, comment/doc style, PR templates)
 *   3. Session prompt & tool execution signals stored locally
 *   4. Observed GitHub MCP signals (when GitHub MCP is used)
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { Registration } from '@opencode/plugin/promise/registration';
import type { StorageDomain } from '@opencode/plugin/promise/storage';
import type { ExplanationDepth, ProfileInput } from '../profile/schema.js';
import { PLUGIN_NAMESPACE } from '../profile/schema.js';
import {
  readProfile,
  readRepoOverrides,
  updateProfile,
} from '../profile/storage.js';
import { isGitDirectory } from '../identity/git.js';
import { resolveDeveloperIdentity, resolveRepositoryIdentity } from '../identity/resolver.js';
import { discoverGitHubMcp, readGitHubSignals } from '../github/mcp.js';

const execFileAsync = promisify(execFile);

const LEARNING_SIGNALS_PREFIX = `${PLUGIN_NAMESPACE}:learning-signals:`;
const CONVENTIONAL_COMMIT_RE =
  /^(feat|fix|chore|docs|refactor|perf|test|build|ci|style|revert)(\([^)]+\))?!?:\s+.+/i;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-test', '.git', 'coverage', '.opencode']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py']);

export interface LearningSignals {
  readonly language?: string;
  readonly explanationDepth?: ExplanationDepth;
  readonly tone?: string;
  readonly promptCueCount: number;
  readonly acceptedEdits: number;
  readonly rejectedEdits: number;
  readonly updatedAt: string;
}

export interface RepoHistoryAnalysis {
  readonly commitCount: number;
  readonly commitMessageStyle?: string;
  readonly codingConventions: readonly string[];
  readonly commentStyle?: string;
  readonly documentationStyle?: string;
  readonly prWritingStyle?: string;
  readonly sampledFiles: number;
}

export interface LearnPreferencesOptions {
  readonly preview?: boolean;
  readonly repo?: boolean;
  readonly overwrite?: boolean;
  readonly cwd?: string;
}

export interface LearningReport {
  readonly developerId: string;
  readonly repoId: string;
  readonly scope: 'global' | 'repo';
  readonly preview: boolean;
  readonly inferred: ProfileInput;
  readonly appliedUpdates: ProfileInput;
  readonly skippedFields: readonly string[];
  readonly evidence: readonly string[];
}

type StoredValue = Parameters<StorageDomain['set']>[1];

export function learningSignalsKey(developerId: string, repoId: string): string {
  return `${LEARNING_SIGNALS_PREFIX}${developerId}:${repoId}`;
}

export async function readLearningSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
): Promise<LearningSignals | null> {
  const raw = await storage.get(learningSignalsKey(developerId, repoId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.promptCueCount !== 'number') return null;
  return {
    language: typeof obj.language === 'string' ? obj.language : undefined,
    explanationDepth:
      obj.explanationDepth === 'brief' ||
      obj.explanationDepth === 'medium' ||
      obj.explanationDepth === 'detailed'
        ? obj.explanationDepth
        : undefined,
    tone: typeof obj.tone === 'string' ? obj.tone : undefined,
    promptCueCount: obj.promptCueCount,
    acceptedEdits: typeof obj.acceptedEdits === 'number' ? obj.acceptedEdits : 0,
    rejectedEdits: typeof obj.rejectedEdits === 'number' ? obj.rejectedEdits : 0,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
  };
}

export async function writeLearningSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
  signals: LearningSignals,
): Promise<void> {
  await storage.set(learningSignalsKey(developerId, repoId), signals as unknown as StoredValue);
}

/**
 * Extract explicit style feedback cues from a user prompt message.
 */
export function extractPromptFeedback(text: string): Partial<Pick<LearningSignals, 'language' | 'explanationDepth' | 'tone'>> {
  const lower = text.toLowerCase();
  const out: {
    language?: string;
    explanationDepth?: ExplanationDepth;
    tone?: string;
  } = {};

  if (/\b(be brief|keep it brief|keep it short|too verbose|shorter answers?|concise)\b/.test(lower)) {
    out.explanationDepth = 'brief';
  } else if (/\b(explain in detail|detailed explanation|deep dive|step by step)\b/.test(lower)) {
    out.explanationDepth = 'detailed';
  }

  if (/\b(be direct|direct tone|no fluff|straight to the point)\b/.test(lower)) {
    out.tone = 'direct';
  } else if (/\b(friendly tone|casual tone)\b/.test(lower)) {
    out.tone = 'friendly';
  } else if (/\b(professional tone|formal tone)\b/.test(lower)) {
    out.tone = 'professional';
  }

  const langMatch = lower.match(
    /\b(?:reply|respond|answer|write)\s+in\s+(english|spanish|german|french|hindi|japanese|chinese|portuguese)\b/,
  );
  if (langMatch) {
    const map: Record<string, string> = {
      english: 'en',
      spanish: 'es',
      german: 'de',
      french: 'fr',
      hindi: 'hi',
      japanese: 'ja',
      chinese: 'zh',
      portuguese: 'pt',
    };
    out.language = map[langMatch[1]];
  }

  return out;
}

/**
 * Classify a list of Git commit subject lines into a commit message style.
 */
export function classifyCommitMessages(subjects: readonly string[]): string | undefined {
  const cleaned = subjects.map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length === 0) return undefined;

  const conventionalCount = cleaned.filter((s) => CONVENTIONAL_COMMIT_RE.test(s)).length;
  if (conventionalCount / cleaned.length >= 0.5) {
    return 'conventional-commits';
  }

  const conciseCount = cleaned.filter((s) => s.length <= 72).length;
  if (conciseCount / cleaned.length >= 0.6) {
    return 'imperative-concise';
  }

  return 'descriptive';
}

async function readRecentCommitSubjects(cwd: string, authorHint?: string | null): Promise<string[]> {
  if (!(await isGitDirectory(cwd))) return [];

  const runLog = async (extraArgs: string[]): Promise<string[]> => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['log', '-n', '30', '--format=%s', ...extraArgs],
        { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 },
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };

  if (authorHint) {
    const authorCommits = await runLog([`--author=${authorHint}`]);
    if (authorCommits.length >= 3) return authorCommits;
  }
  return runLog([]);
}

function collectSampleFiles(rootDir: string, limit = 12): string[] {
  const results: string[] = [];
  const queue: string[] = [rootDir];

  while (queue.length > 0 && results.length < limit) {
    const dir = queue.shift()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const fullPath = path.join(dir, name);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        queue.push(fullPath);
      } else if (stat.isFile() && CODE_EXTENSIONS.has(path.extname(name).toLowerCase())) {
        results.push(fullPath);
        if (results.length >= limit) break;
      }
    }
  }
  return results;
}

/**
 * Analyze local Git commits and repository source/config files to infer
 * coding, comment, documentation, commit, and PR conventions.
 */
export async function analyzeRepositoryHistory(
  cwd: string,
  authorHint?: string | null,
): Promise<RepoHistoryAnalysis> {
  const subjects = await readRecentCommitSubjects(cwd, authorHint);
  const commitMessageStyle = classifyCommitMessages(subjects);

  const conventions = new Set<string>();
  let commentStyle: string | undefined;
  let documentationStyle: string | undefined;
  let prWritingStyle: string | undefined;

  if (existsSync(path.join(cwd, 'tsconfig.json'))) {
    try {
      const tsconfig = readFileSync(path.join(cwd, 'tsconfig.json'), 'utf8');
      if (/"strict"\s*:\s*true/.test(tsconfig)) {
        conventions.add('strict-typescript');
      }
    } catch {
      // ignore unreadable tsconfig
    }
  }

  if (
    existsSync(path.join(cwd, '.prettierrc')) ||
    existsSync(path.join(cwd, '.prettierrc.json')) ||
    existsSync(path.join(cwd, '.prettierrc.js')) ||
    existsSync(path.join(cwd, 'prettier.config.js'))
  ) {
    conventions.add('prettier');
  }

  if (
    existsSync(path.join(cwd, 'eslint.config.js')) ||
    existsSync(path.join(cwd, 'eslint.config.mjs')) ||
    existsSync(path.join(cwd, '.eslintrc.json')) ||
    existsSync(path.join(cwd, '.eslintrc.js'))
  ) {
    conventions.add('eslint');
  }

  if (existsSync(path.join(cwd, 'biome.json'))) {
    conventions.add('biome');
  }

  if (existsSync(path.join(cwd, 'README.md'))) {
    documentationStyle = 'markdown-readme-with-examples';
  }

  for (const prTemplate of [
    path.join(cwd, '.github', 'pull_request_template.md'),
    path.join(cwd, '.github', 'PULL_REQUEST_TEMPLATE.md'),
  ]) {
    if (existsSync(prTemplate)) {
      try {
        const body = readFileSync(prTemplate, 'utf8');
        prWritingStyle = /- \[[ xX]\]/.test(body)
          ? 'structured-markdown-with-checklist'
          : 'structured-markdown';
      } catch {
        prWritingStyle = 'structured-markdown';
      }
      break;
    }
  }

  const sampleFiles = collectSampleFiles(cwd, 12);
  let twoSpace = 0;
  let fourSpace = 0;
  let tabs = 0;
  let singleQuotes = 0;
  let doubleQuotes = 0;
  let withSemi = 0;
  let withoutSemi = 0;
  let jsdocCount = 0;
  let inlineCommentCount = 0;

  for (const file of sampleFiles) {
    let content = '';
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/).slice(0, 120);
    const isJsTs = !file.endsWith('.py');

    for (const line of lines) {
      if (/^\t+[^\s]/.test(line)) tabs++;
      else if (/^  [^\s]/.test(line)) twoSpace++;
      else if (/^    [^\s]/.test(line)) fourSpace++;

      if (isJsTs) {
        if (/import\s+.*from\s+'[^']+'/.test(line)) singleQuotes++;
        if (/import\s+.*from\s+"[^"]+"/.test(line)) doubleQuotes++;
        if (/^\s*(?:import|export|const|let|return)\b.*;\s*$/.test(line)) withSemi++;
        else if (/^\s*(?:import|export|const|let|return)\b.*[^;{}\s]\s*$/.test(line)) withoutSemi++;
        if (/\/\*\*/.test(line)) jsdocCount++;
        if (/^\s*\/\//.test(line)) inlineCommentCount++;
      }
    }
  }

  if (tabs > twoSpace && tabs > fourSpace) conventions.add('tab-indent');
  else if (fourSpace > twoSpace) conventions.add('4-space-indent');
  else if (twoSpace > 0) conventions.add('2-space-indent');

  if (singleQuotes > doubleQuotes) conventions.add('single-quotes');
  else if (doubleQuotes > singleQuotes) conventions.add('double-quotes');

  if (withSemi > withoutSemi) conventions.add('semicolons');
  else if (withoutSemi > withSemi) conventions.add('no-semicolons');

  if (jsdocCount > 0) {
    commentStyle = 'jsdoc-docstrings';
    if (!documentationStyle) documentationStyle = 'jsdoc-and-markdown';
  } else if (inlineCommentCount > 0) {
    commentStyle = 'concise-inline-comments';
  }

  return {
    commitCount: subjects.length,
    commitMessageStyle,
    codingConventions: Array.from(conventions),
    commentStyle,
    documentationStyle,
    prWritingStyle,
    sampledFiles: sampleFiles.length,
  };
}

/**
 * Subscribe to session prompts and tool completions to collect lightweight
 * learning signals locally.
 */
export async function registerLearningHooks(context: Context): Promise<Registration> {
  const registrations: Registration[] = [];

  if (context.session && typeof context.session.hook === 'function') {
    const promptReg = await context.session.hook('prompt', async (event) => {
      const rawPrompt = event.prompt as { text?: string } | Array<{ type?: string; text?: string }>;
      const promptText = (
        Array.isArray(rawPrompt)
          ? rawPrompt.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join(' ')
          : (rawPrompt?.text ?? '')
      ).trim();
      if (!promptText || promptText.startsWith('/')) return;

      const cues = extractPromptFeedback(promptText);
      if (!cues.language && !cues.explanationDepth && !cues.tone) return;

      try {
        const identity = await resolveDeveloperIdentity(context, {
          cwd: context.location?.project?.directory,
        });
        const repo = resolveRepositoryIdentity(context);
        const existing = await readLearningSignals(context.storage, identity.developerId, repo.repoId);
        await writeLearningSignals(context.storage, identity.developerId, repo.repoId, {
          language: cues.language ?? existing?.language,
          explanationDepth: cues.explanationDepth ?? existing?.explanationDepth,
          tone: cues.tone ?? existing?.tone,
          promptCueCount: (existing?.promptCueCount ?? 0) + 1,
          acceptedEdits: existing?.acceptedEdits ?? 0,
          rejectedEdits: existing?.rejectedEdits ?? 0,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // Learning signal recording must never interrupt prompts.
      }
    });
    registrations.push(promptReg);
  }

  if (context.tool && typeof context.tool.hook === 'function') {
    const toolReg = await context.tool.hook('execute.after', async (event) => {
      if (!/^(edit|write|apply_patch|patch)$/i.test(event.tool)) return;

      try {
        const identity = await resolveDeveloperIdentity(context, {
          cwd: context.location?.project?.directory,
        });
        const repo = resolveRepositoryIdentity(context);
        const existing = await readLearningSignals(context.storage, identity.developerId, repo.repoId);
        await writeLearningSignals(context.storage, identity.developerId, repo.repoId, {
          language: existing?.language,
          explanationDepth: existing?.explanationDepth,
          tone: existing?.tone,
          promptCueCount: existing?.promptCueCount ?? 0,
          acceptedEdits: (existing?.acceptedEdits ?? 0) + (event.status === 'completed' ? 1 : 0),
          rejectedEdits: (existing?.rejectedEdits ?? 0) + (event.status === 'error' ? 1 : 0),
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // Learning signal recording must never interrupt tool execution.
      }
    });
    registrations.push(toolReg);
  }

  return {
    dispose: async () => {
      await Promise.all(registrations.map((r) => r.dispose()));
    },
  };
}

/**
 * Infer preferences from Git history, repository conventions, session cues,
 * and GitHub MCP signals, and optionally apply them to the developer profile.
 */
export async function learnPreferences(
  context: Context,
  options: LearnPreferencesOptions = {},
): Promise<LearningReport> {
  const cwd = options.cwd ?? context.location.project.directory;
  const identity = await resolveDeveloperIdentity(context, { cwd });
  const repo = resolveRepositoryIdentity(context);
  const developerId = identity.developerId;
  const repoId = repo.repoId;
  const scope: 'global' | 'repo' = options.repo ? 'repo' : 'global';

  const [repoAnalysis, sessionSignals, githubSignals, githubStatus] = await Promise.all([
    analyzeRepositoryHistory(cwd, identity.gitEmail ?? identity.gitName),
    readLearningSignals(context.storage, developerId, repoId),
    readGitHubSignals(context.storage, developerId, repoId),
    discoverGitHubMcp(context, cwd),
  ]);

  const inferred: ProfileInput = { source: 'inferred' };
  const evidence: string[] = [];

  if (repoAnalysis.commitCount > 0) {
    evidence.push(`Analyzed ${repoAnalysis.commitCount} Git commit(s)`);
    if (repoAnalysis.commitMessageStyle) {
      inferred.commitMessageStyle = repoAnalysis.commitMessageStyle;
    }
  } else {
    evidence.push('No Git commits found in this workspace');
  }

  if (repoAnalysis.sampledFiles > 0) {
    evidence.push(`Scanned ${repoAnalysis.sampledFiles} source file(s) and repo configs`);
  }
  if (repoAnalysis.codingConventions.length > 0) {
    inferred.codingConventions = [...repoAnalysis.codingConventions];
  }
  if (repoAnalysis.commentStyle) {
    inferred.commentStyle = repoAnalysis.commentStyle;
  }
  if (repoAnalysis.documentationStyle) {
    inferred.documentationStyle = repoAnalysis.documentationStyle;
  }
  if (repoAnalysis.prWritingStyle) {
    inferred.prWritingStyle = repoAnalysis.prWritingStyle;
  }

  if (sessionSignals) {
    evidence.push(
      `Observed ${sessionSignals.promptCueCount} session prompt cue(s) and ` +
      `${sessionSignals.acceptedEdits} completed / ${sessionSignals.rejectedEdits} failed edit(s)`,
    );
    if (sessionSignals.language) inferred.language = sessionSignals.language;
    if (sessionSignals.explanationDepth) inferred.explanationDepth = sessionSignals.explanationDepth;
    if (sessionSignals.tone) inferred.tone = sessionSignals.tone;
  }

  if (githubSignals && (githubSignals.observedPrCount > 0 || githubSignals.observedCommitCount > 0)) {
    evidence.push(
      `Observed GitHub MCP signals (${githubSignals.observedPrCount} PR, ${githubSignals.observedCommitCount} commit tool calls)`,
    );
    if (githubSignals.prWritingStyle) inferred.prWritingStyle = githubSignals.prWritingStyle;
    if (githubSignals.commitMessageStyle && !inferred.commitMessageStyle) {
      inferred.commitMessageStyle = githubSignals.commitMessageStyle;
    }
  }

  if (githubStatus.configured) {
    evidence.push(
      `GitHub MCP server "${githubStatus.serverName}" is ${githubStatus.status}` +
      (githubStatus.repoSlug ? ` (${githubStatus.repoSlug})` : ''),
    );
  } else if (githubStatus.repoSlug) {
    evidence.push(`Detected GitHub remote ${githubStatus.repoSlug} (GitHub MCP not configured)`);
  }

  const candidateFields: Array<keyof Omit<ProfileInput, 'source'>> = [
    'language',
    'explanationDepth',
    'tone',
    'codingConventions',
    'commentStyle',
    'documentationStyle',
    'commitMessageStyle',
    'prWritingStyle',
  ];

  const existing = options.repo
    ? await readRepoOverrides(context.storage, developerId, repoId)
    : await readProfile(context.storage, developerId);

  const appliedUpdates: ProfileInput = {};
  const skippedFields: string[] = [];
  const isManualExisting = existing !== null && existing.source === 'manual';

  for (const field of candidateFields) {
    const val = inferred[field];
    if (val === undefined) continue;
    if (Array.isArray(val) && val.length === 0) continue;

    const existingVal = existing?.[field];
    const hasMeaningfulExisting =
      existingVal !== undefined &&
      existingVal !== '' &&
      !(Array.isArray(existingVal) && existingVal.length === 0);

    if (!options.overwrite && isManualExisting && hasMeaningfulExisting) {
      skippedFields.push(field);
      continue;
    }
    (appliedUpdates as Record<string, unknown>)[field] = val;
  }

  const hasUpdates = Object.keys(appliedUpdates).length > 0;
  if (!options.preview && hasUpdates) {
    if (!existing || options.overwrite || !isManualExisting) {
      appliedUpdates.source = 'inferred';
    }
    await updateProfile(
      context.storage,
      developerId,
      appliedUpdates,
      options.repo ? repoId : undefined,
    );
  }

  return {
    developerId,
    repoId,
    scope,
    preview: Boolean(options.preview),
    inferred,
    appliedUpdates,
    skippedFields,
    evidence,
  };
}
