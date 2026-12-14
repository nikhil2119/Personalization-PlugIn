import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@opencode/plugin/promise/plugin';
import {
  analyzeRepositoryHistory,
  classifyCommitMessages,
  extractPromptFeedback,
  learnPreferences,
  readLearningSignals,
  registerLearningHooks,
} from '../src/learning/index.js';
import { createProfile, readProfile, readRepoOverrides } from '../src/profile/index.js';
import { normalizeRepoId } from '../src/identity/index.js';
import { createMemoryStorage } from './helpers.js';

function createLearningContext(directory: string) {
  const storage = createMemoryStorage();
  const promptHooks: Array<(event: { prompt: { text: string } }) => Promise<void>> = [];
  const toolHooks: Array<(event: { tool: string; status: string; result?: unknown }) => Promise<void>> = [];

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-learn',
        directory,
        canonical: directory,
      },
    },
    storage,
    mcp: {
      async list() {
        return [];
      },
    },
    tool: {
      async list() {
        return [];
      },
      async hook(name: string, fn: (event: { tool: string; status: string; result?: unknown }) => Promise<void>) {
        if (name === 'execute.after') toolHooks.push(fn);
        return { dispose: async () => undefined };
      },
    },
    session: {
      async hook(name: string, fn: (event: { prompt: { text: string } }) => Promise<void>) {
        if (name === 'prompt') promptHooks.push(fn);
        return { dispose: async () => undefined };
      },
    },
  } as unknown as Context;

  return { context, storage, promptHooks, toolHooks };
}

test('classifyCommitMessages and extractPromptFeedback detect conventions and prompt cues', () => {
  assert.equal(
    classifyCommitMessages(['feat: add login', 'fix(auth): token check', 'docs: update readme']),
    'conventional-commits',
  );
  assert.equal(
    classifyCommitMessages(['Add login screen', 'Fix button spacing']),
    'imperative-concise',
  );

  assert.deepEqual(
    extractPromptFeedback('Please be brief and reply in Spanish with a direct tone'),
    { explanationDepth: 'brief', language: 'es', tone: 'direct' },
  );
});

test('analyzeRepositoryHistory and learnPreferences infer conventions while respecting manual profiles', async () => {
  const repoDir = mkdtempSync(path.join(tmpdir(), 'dp-learn-repo-'));
  try {
    mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    mkdirSync(path.join(repoDir, '.github'), { recursive: true });
    writeFileSync(path.join(repoDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
    writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n');
    writeFileSync(path.join(repoDir, '.github', 'pull_request_template.md'), '## Summary\n- [ ] Tests\n');
    writeFileSync(
      path.join(repoDir, 'src', 'app.ts'),
      "import { x } from './x.js';\n/** App helper. */\nexport function run() {\n  const a = 1;\n  return a + x;\n}\n",
    );

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: initial commit'], { cwd: repoDir, stdio: 'ignore' });

    const analysis = await analyzeRepositoryHistory(repoDir, 'test@example.com');
    assert.equal(analysis.commitCount, 1);
    assert.equal(analysis.commitMessageStyle, 'conventional-commits');
    assert.equal(analysis.prWritingStyle, 'structured-markdown-with-checklist');
    assert.equal(analysis.commentStyle, 'jsdoc-docstrings');
    assert.ok(analysis.codingConventions.includes('strict-typescript'));
    assert.ok(analysis.codingConventions.includes('2-space-indent'));

    const { context, storage, promptHooks, toolHooks } = createLearningContext(repoDir);
    const reg = await registerLearningHooks(context);

    await promptHooks[0]({
      prompt: { text: 'Keep it brief and be direct please' },
    });
    await toolHooks[0]({ tool: 'edit', status: 'completed' });

    const signals = await readLearningSignals(storage, 'test@example.com', normalizeRepoId(repoDir));
    assert.equal(signals?.explanationDepth, 'brief');
    assert.equal(signals?.tone, 'direct');
    assert.equal(signals?.acceptedEdits, 1);

    // Existing manual tone should be preserved unless overwrite=true.
    await createProfile(storage, 'test@example.com', { tone: 'friendly', source: 'manual' });
    const previewReport = await learnPreferences(context, { preview: true });
    assert.equal(previewReport.preview, true);
    assert.ok(previewReport.skippedFields.includes('tone'));

    const applied = await learnPreferences(context, { repo: true });
    assert.equal(applied.scope, 'repo');
    const repoOverride = await readRepoOverrides(storage, 'test@example.com', applied.repoId);
    assert.equal(repoOverride?.commitMessageStyle, 'conventional-commits');
    assert.equal(repoOverride?.explanationDepth, 'brief');

    const overwritten = await learnPreferences(context, { overwrite: true });
    assert.equal(overwritten.skippedFields.length, 0);
    const updatedGlobal = await readProfile(storage, 'test@example.com');
    assert.equal(updatedGlobal?.tone, 'direct');
    assert.equal(updatedGlobal?.source, 'inferred');

    await reg.dispose();
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
