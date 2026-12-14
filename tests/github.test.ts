import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { CommandInvocation } from '@opencode/plugin/promise/command';
import {
  discoverGitHubMcp,
  extractGitHubSignalsFromToolOutput,
  readGitHubSignals,
  registerGitHubMcpHooks,
  registerGitHubMcpServer,
} from '../src/github/index.js';
import { parseGitHubRepoSlug } from '../src/identity/index.js';
import { handlePreferencesCommand } from '../src/commands/preferences.js';
import { createMemoryStorage } from './helpers.js';

test('parseGitHubRepoSlug and extractGitHubSignalsFromToolOutput parse remotes and PR/commit styles', () => {
  assert.equal(parseGitHubRepoSlug('https://github.com/octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseGitHubRepoSlug('git@github.com:octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseGitHubRepoSlug('https://gitlab.com/org/repo.git'), null);

  const prSignal = extractGitHubSignalsFromToolOutput(
    'github_get_pull_request',
    '## Summary\nFixes auth\n\n## Testing\n- [x] Unit tests pass',
  );
  assert.equal(prSignal.prObserved, true);
  assert.equal(prSignal.prWritingStyle, 'structured-markdown-with-checklist');

  const commitSignal = extractGitHubSignalsFromToolOutput(
    'github_list_commits',
    '["feat(api): add endpoint", "fix: edge case"]',
  );
  assert.equal(commitSignal.commitObserved, true);
  assert.equal(commitSignal.commitMessageStyle, 'conventional-commits');
});

test('discoverGitHubMcp, registerGitHubMcpServer, hooks, and /preferences github command work together', async () => {
  const storage = createMemoryStorage();
  const mcpStore = new Map<string, Record<string, unknown>>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const toolHooks: Array<(event: { tool: string; status: string; result?: unknown }) => Promise<void>> = [];
  let reloaded = false;

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-gh',
        directory: 'C:\\non-git-gh-test',
        canonical: 'C:\\non-git-gh-test',
      },
    },
    storage,
    session: {
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push(input);
      },
    },
    mcp: {
      async list() {
        return Array.from(mcpStore.entries()).map(([name, cfg]) => ({
          name,
          status: { status: 'connected' },
          ...cfg,
        }));
      },
      async transform(fn: (editor: { get: (n: string) => unknown; set: (n: string, c: unknown) => void }) => void) {
        fn({
          get: (n) => mcpStore.get(n),
          set: (n, c) => mcpStore.set(n, c as Record<string, unknown>),
        });
        return { dispose: async () => undefined };
      },
      async reload() {
        reloaded = true;
      },
    },
    tool: {
      async list() {
        return mcpStore.has('github')
          ? [{ id: 'github_get_pull_request' }, { id: 'github_list_commits' }]
          : [];
      },
      async hook(name: string, fn: (event: { tool: string; status: string; result?: unknown }) => Promise<void>) {
        if (name === 'execute.after') toolHooks.push(fn);
        return { dispose: async () => undefined };
      },
    },
  } as unknown as Context;

  const initial = await discoverGitHubMcp(context);
  assert.equal(initial.configured, false);

  await registerGitHubMcpServer(context, { mode: 'remote' });
  assert.equal(reloaded, true);

  const connected = await discoverGitHubMcp(context);
  assert.equal(connected.configured, true);
  assert.equal(connected.connected, true);
  assert.deepEqual(connected.tools, ['github_get_pull_request', 'github_list_commits']);

  const hookReg = await registerGitHubMcpHooks(context);
  await toolHooks[0]({
    tool: 'github_get_pull_request',
    status: 'completed',
    result: '## Summary\nRefactor storage\n- [x] Verified',
  });
  const savedSignals = await readGitHubSignals(storage, 'unknown-developer', 'c-/non-git-gh-test');
  assert.equal(savedSignals?.observedPrCount, 1);
  assert.equal(savedSignals?.prWritingStyle, 'structured-markdown-with-checklist');

  await handlePreferencesCommand(context, {
    sessionID: 'sess-gh',
    prompt: { text: '/preferences github' },
  } as unknown as CommandInvocation);
  assert.match(prompts.at(-1)?.text ?? '', /MCP configured: yes \(github\)/);
  assert.match(prompts.at(-1)?.text ?? '', /Inferred PR style: structured-markdown-with-checklist/);

  await hookReg.dispose();
});
