import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionContext } from '@opencode/plugin/promise/session';
import { buildProfile } from '../src/profile/index.js';
import { injectProfileIntoContext } from '../src/context/injection.js';

test('injectProfileIntoContext appends structured preferences without replacing existing system parts', async () => {
  const input: SessionContext = {
    system: [{ type: 'text', text: 'Mandatory repo rules' }],
  } as unknown as SessionContext;

  await injectProfileIntoContext(input, {
    resolveDeveloperId: async () => 'alice@example.com',
    resolveRepoId: () => 'c-/repos/app',
    loadProfile: async (developerId) =>
      buildProfile(developerId, {
        language: 'es',
        explanationDepth: 'brief',
        tone: 'direct',
        codingConventions: ['2-space-indent', 'strict-types'],
      }),
  });

  assert.equal(input.system.length, 2);
  assert.equal((input.system[0] as { text: string }).text, 'Mandatory repo rules');
  const injected = (input.system[1] as { text: string }).text;
  assert.match(injected, /Language: es/);
  assert.match(injected, /Explanation depth: brief/);
  assert.match(injected, /Tone: direct/);
  assert.match(injected, /2-space-indent; strict-types/);
});

test('injectProfileIntoContext falls back to defaults if identity/storage throws', async () => {
  const input: SessionContext = { system: [] } as unknown as SessionContext;

  await injectProfileIntoContext(input, {
    resolveDeveloperId: async () => {
      throw new Error('git unavailable');
    },
    resolveRepoId: () => 'c-/repos/app',
    loadProfile: async () => null,
  });

  assert.equal(input.system.length, 1);
  const injected = (input.system[0] as { text: string }).text;
  assert.match(injected, /Language: en/);
  assert.match(injected, /Explanation depth: medium/);
});
