import test from 'node:test';
import assert from 'node:assert/strict';

test('createQuestionnaireController enforces single settlement between submit and cancel', async () => {
  // Import compiled ESM bundle emitted by scripts/build-tui.mjs.
  const tuiModuleUrl = new URL('../../dist/tui.js', import.meta.url).href;
  const { createQuestionnaireController } = (await import(tuiModuleUrl)) as {
    createQuestionnaireController: (
      context: unknown,
      form: unknown,
      location?: unknown,
      onSettled?: () => void,
    ) => {
      values: Record<string, string>;
      setValue: (key: string, value: string) => void;
      submit: () => Promise<void>;
      cancel: () => Promise<void>;
      isSettled: () => boolean;
    };
  };

  const replies: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  let clearCalls = 0;
  let settledCount = 0;

  let controllerRef: { cancel: () => Promise<void> } | null = null;
  const mockContext = {
    ui: {
      dialog: {
        clear() {
          clearCalls++;
          // Simulate dialog onClose triggering cancel after submit clears dialog.
          void controllerRef?.cancel();
        },
      },
    },
    data: {
      session: {
        form: {
          async reply(payload: Record<string, unknown>) {
            replies.push(payload);
          },
          async cancel(payload: Record<string, unknown>) {
            cancels.push(payload);
          },
        },
      },
    },
  };

  const form = {
    id: 'frm-1',
    sessionID: 'sess-1',
    title: 'Setup',
    fields: [
      { key: 'language', type: 'string', default: 'en' },
      { key: 'tone', type: 'string', default: 'professional' },
    ],
  };

  const controller = createQuestionnaireController(
    mockContext,
    form,
    undefined,
    () => {
      settledCount++;
    },
  );
  controllerRef = controller;

  assert.equal(controller.values.language, 'en');
  controller.setValue('language', 'es');
  await controller.submit();
  await controller.cancel();

  assert.equal(controller.isSettled(), true);
  assert.equal(settledCount, 1);
  assert.equal(clearCalls, 1);
  assert.equal(replies.length, 1);
  assert.equal(cancels.length, 0);
  assert.deepEqual(replies[0].answer, { language: 'es', tone: 'professional' });
});
