import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@opencode/plugin/promise/plugin';
import {
  clearManualIdentity,
  getManualIdentity,
  isValidNormalizedIdentity,
  isValidNormalizedRepoId,
  normalizeIdentity,
  normalizeRepoId,
  resolveDeveloperIdentity,
  resolveRepositoryIdentity,
  setManualIdentity,
} from '../src/identity/index.js';
import { createMemoryStorage } from './helpers.js';

function createMockContext(directory = 'C:\\Users\\Demo\\My Project'): Context {
  return {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-1',
        directory,
        canonical: directory,
      },
    },
    storage: createMemoryStorage(),
  } as unknown as Context;
}

test('identity normalization preserves safe characters and strips colons/unsafe chars', () => {
  assert.equal(normalizeIdentity('  Alice@Example.COM '), 'alice@example.com');
  assert.equal(normalizeIdentity('Alice Smith'), 'alice-smith');
  assert.equal(normalizeRepoId('C:\\Users\\DELL\\Custom_PlugIn2\\'), 'c-/users/dell/custom_plugin2');
  assert.equal(isValidNormalizedIdentity('alice@example.com'), true);
  assert.equal(isValidNormalizedIdentity('bad:id'), false);
  assert.equal(isValidNormalizedRepoId('c-/repo'), true);
});

test('developer identity prioritizes git-email > git-name > manual > fallback', async () => {
  const ctx = createMockContext();

  const fromEmail = await resolveDeveloperIdentity(ctx, {
    gitIdentity: { email: 'Alice@Example.com', name: 'Alice' },
  });
  assert.equal(fromEmail.source, 'git-email');
  assert.equal(fromEmail.developerId, 'alice@example.com');

  const fromName = await resolveDeveloperIdentity(ctx, {
    gitIdentity: { email: null, name: 'Alice Smith' },
  });
  assert.equal(fromName.source, 'git-name');
  assert.equal(fromName.developerId, 'alice-smith');

  const fallback = await resolveDeveloperIdentity(ctx, {
    gitIdentity: { email: null, name: null },
  });
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.developerId, 'unknown-developer');

  await setManualIdentity(ctx, 'Manual User');
  assert.equal(await getManualIdentity(ctx), 'manual-user');

  const manual = await resolveDeveloperIdentity(ctx, {
    gitIdentity: { email: null, name: null },
  });
  assert.equal(manual.source, 'manual');
  assert.equal(manual.developerId, 'manual-user');

  await clearManualIdentity(ctx);
  assert.equal(await getManualIdentity(ctx), null);

  const repo = resolveRepositoryIdentity(ctx);
  assert.equal(repo.repoId, 'c-/users/demo/my-project');
});
