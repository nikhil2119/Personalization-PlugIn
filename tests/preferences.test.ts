import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@opencode/plugin/promise/plugin';
import type { CommandInvocation } from '@opencode/plugin/promise/command';
import {
  handlePreferencesCommand,
  onboardingFormFields,
  parseKeyValues,
  registerOnboardingFormHandler,
  validateOnboardingAnswers,
} from '../src/commands/preferences.js';
import { createMemoryStorage } from './helpers.js';

interface PromptCall {
  sessionID: string;
  text: string;
}

function createHarness(directory: string) {
  const storage = createMemoryStorage();
  const prompts: PromptCall[] = [];
  const createdForms: Array<{
    id: string;
    fields: Array<{ key: string; default?: string }>;
  }> = [];
  const listeners: Array<(event: unknown) => void> = [];

  const context = {
    app: { version: '2.5.1' },
    location: {
      project: {
        id: 'proj-test',
        directory,
        canonical: directory,
      },
    },
    storage,
    session: {
      async prompt(input: PromptCall) {
        prompts.push(input);
      },
      form: {
        async create(input: { id: string; fields: Array<{ key: string; default?: string }> }) {
          createdForms.push(input);
          return { id: input.id };
        },
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              const next = await new Promise<unknown>((resolve) => {
                const onAbort = () => resolve(null);
                signal.addEventListener('abort', onAbort, { once: true });
                listeners.push((ev) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(ev);
                });
              });
              if (next === null) break;
              yield next;
            }
          },
        };
      },
    },
  } as unknown as Context;

  const invoke = async (text: string) => {
    const invocation = {
      sessionID: 'sess-1',
      prompt: { text },
    } as unknown as CommandInvocation;
    await handlePreferencesCommand(context, invocation);
  };

  const emitEvent = (event: unknown) => {
    const listener = listeners.shift();
    if (listener) listener(event);
  };

  return { context, storage, prompts, createdForms, invoke, emitEvent };
}

test('parseKeyValues and validateOnboardingAnswers handle multi-word values and validation', () => {
  assert.deepEqual(
    parseKeyValues('tone=friendly and direct language=es'),
    { tone: 'friendly and direct', language: 'es' },
  );
  assert.equal(validateOnboardingAnswers({ explanationDepth: 'brief' }), null);
  assert.match(validateOnboardingAnswers({ explanationDepth: 'ultra' }) ?? '', /brief, medium, or detailed/);
  assert.equal(onboardingFormFields({ includeManualIdentity: true })[0].key, 'developerId');
});

test('commands support manual identity, show array comparison, and setup editing', async () => {
  // Non-git temp dir forces fallback/manual identity instead of reading host Git config.
  const tempDir = mkdtempSync(path.join(tmpdir(), 'dp-plugin-test-'));
  try {
    const h = createHarness(tempDir);
    const reg = await registerOnboardingFormHandler(h.context);

    await h.invoke('/preferences show');
    assert.match(h.prompts.at(-1)?.text ?? '', /Developer: unknown-developer/);
    assert.match(h.prompts.at(-1)?.text ?? '', /No personalization profile found/);

    // Setup opens form with manual developerId field and pre-fills defaults.
    await h.invoke('/preferences setup');
    assert.equal(h.createdForms.length, 1);
    assert.equal(h.createdForms[0].fields[0].key, 'developerId');

    // Emit form.replied with manual identity and preferences.
    h.emitEvent({
      type: 'form.replied',
      data: {
        id: h.createdForms[0].id,
        answer: {
          developerId: 'Nikhil',
          language: 'en',
          explanationDepth: 'brief',
          tone: 'direct',
          codingConventions: 'prettier, 2-space-indent',
        },
      },
    });
    // Wait briefly for async form handler to settle.
    await new Promise((r) => setTimeout(r, 20));
    assert.match(h.prompts.at(-1)?.text ?? '', /Setup complete/);

    // Setting identical codingConventions on repo should NOT report a diff override.
    await h.invoke('/preferences update codingConventions=prettier,2-space-indent repo=true');
    await h.invoke('/preferences show');
    const showOutput = h.prompts.at(-1)?.text ?? '';
    assert.match(showOutput, /Developer: nikhil/);
    assert.match(showOutput, /### Repository overrides\n\(none\)/);

    // Re-running setup when profile already exists pre-fills existing values for editing.
    await h.invoke('/preferences setup');
    assert.equal(h.createdForms.length, 2);
    const langField = h.createdForms[1].fields.find((f) => f.key === 'language');
    assert.equal(langField?.default, 'en');

    // Clearing manual identity via /preferences update identity=clear.
    await h.invoke('/preferences update identity=clear');
    assert.match(h.prompts.at(-1)?.text ?? '', /Cleared manual developer identity/);

    await reg.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
