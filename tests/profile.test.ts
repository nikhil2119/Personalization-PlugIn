import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProfile,
  buildRepoOverride,
  createProfile,
  readProfile,
  readRepoOverrides,
  resetProfile,
  resolveEffectiveProfile,
  safeProfile,
  safeRepoOverride,
  updateProfile,
} from '../src/profile/index.js';
import { createMemoryStorage } from './helpers.js';

test('profile schema guards accept valid profiles and reject invalid data', () => {
  const profile = buildProfile('alice@example.com', { language: 'es', explanationDepth: 'brief' });
  assert.equal(safeProfile(profile)?.language, 'es');
  assert.equal(safeProfile({ developerId: 'alice' }), null);

  const override = buildRepoOverride('alice@example.com', { tone: 'direct' });
  assert.equal(safeRepoOverride(override)?.tone, 'direct');
  assert.equal(safeRepoOverride({ developerId: 'alice', unknownField: 123 }), null);
});

test('storage layers global and partial repo overrides without clobbering global values', async () => {
  const storage = createMemoryStorage();
  const dev = 'alice@example.com';
  const repo = 'c-/repos/demo';

  await createProfile(storage, dev, { language: 'es', tone: 'friendly', explanationDepth: 'detailed' });
  await updateProfile(storage, dev, { language: 'en', codingConventions: ['prettier'] }, repo);

  const global = await readProfile(storage, dev);
  const override = await readRepoOverrides(storage, dev, repo);
  const effective = await resolveEffectiveProfile(storage, dev, repo);

  assert.equal(global?.language, 'es');
  assert.equal(override?.language, 'en');
  assert.equal(override?.tone, undefined);
  assert.equal(effective.language, 'en');
  assert.equal(effective.tone, 'friendly');
  assert.equal(effective.explanationDepth, 'detailed');
  assert.deepEqual(effective.codingConventions, ['prettier']);

  assert.equal(await resetProfile(storage, dev, repo), true);
  assert.equal(await resetProfile(storage, dev, repo), false);
  const afterRepoReset = await resolveEffectiveProfile(storage, dev, repo);
  assert.equal(afterRepoReset.language, 'es');
});
