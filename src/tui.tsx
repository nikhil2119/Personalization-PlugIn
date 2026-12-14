import * as Plugin from '@opencode/plugin/tui/plugin';
import type { Context } from '@opencode/plugin/tui/plugin';
import type { FormInfo, LocationRef } from '@opencode/client';
import { createSignal, For } from 'solid-js';
import { createStore } from 'solid-js/store';
import { useKeyboard } from '@opentui/solid';

export const PLUGIN_ID = 'developer-personalization';
const ONBOARDING_FORM_PURPOSE = 'developer-personalization-setup';

export type StringFormField = Extract<FormInfo['fields'][number], { readonly type: 'string' }>;

export interface QuestionnaireController {
  readonly fields: readonly StringFormField[];
  readonly values: Record<string, string>;
  setValue: (key: string, value: string) => void;
  submit: () => Promise<void>;
  cancel: () => Promise<void>;
  isSettled: () => boolean;
}

/**
 * Create a single-settlement controller for an onboarding form dialog.
 * Guarantees that `reply` and `cancel` are mutually exclusive and called at
 * most once—even when `ui.dialog.clear()` triggers `onClose()` after submit.
 */
export function createQuestionnaireController(
  context: Pick<Context, 'data' | 'ui'>,
  form: FormInfo,
  location?: LocationRef,
  onSettled?: () => void,
): QuestionnaireController {
  const fields = form.fields.filter((f): f is StringFormField => f.type === 'string');
  const initialValues: Record<string, string> = {};
  for (const field of fields) {
    initialValues[field.key] = typeof field.default === 'string' ? field.default : '';
  }

  let settled = false;
  const values: Record<string, string> = { ...initialValues };

  const settle = () => {
    settled = true;
    onSettled?.();
  };

  return {
    fields,
    values,
    setValue(key: string, value: string) {
      values[key] = value;
    },
    isSettled: () => settled,
    async submit() {
      if (settled) return;
      settle();
      context.ui.dialog.clear();
      await context.data.session.form.reply(
        {
          sessionID: form.sessionID,
          formID: form.id,
          answer: { ...values },
        },
        location,
      );
    },
    async cancel() {
      if (settled) return;
      settle();
      context.ui.dialog.clear();
      await context.data.session.form.cancel(
        {
          sessionID: form.sessionID,
          formID: form.id,
        },
        location,
      );
    },
  };
}

/**
 * Open a single custom TUI dialog showing all onboarding fields together
 * with one Submit button and one Cancel action.
 */
export function openOnboardingDialog(
  context: Context,
  form: FormInfo,
  location?: LocationRef,
  onSettled?: () => void,
): QuestionnaireController {
  const controller = createQuestionnaireController(context, form, location, onSettled);

  context.ui.dialog.set({ size: 'large', centered: true });

  context.ui.dialog.show(
    () => {
      const [formValues, setFormValues] = createStore<Record<string, string>>({ ...controller.values });
      const totalItems = controller.fields.length + 2; // fields + Submit + Cancel
      const submitIndex = controller.fields.length;
      const cancelIndex = controller.fields.length + 1;
      const [focusIndex, setFocusIndex] = createSignal(0);

      const updateField = (key: string, value: string) => {
        controller.setValue(key, value);
        setFormValues(key, value);
      };

      const cycleOption = (field: StringFormField, delta: number) => {
        const opts = field.options;
        if (!opts || opts.length === 0) return;
        const currentVal = formValues[field.key] ?? '';
        const currentIdx = opts.findIndex((o) => o.value === currentVal);
        const nextIdx =
          currentIdx === -1
            ? 0
            : (currentIdx + delta + opts.length) % opts.length;
        updateField(field.key, opts[nextIdx].value);
      };

      const triggerSubmit = () => {
        void controller.submit().catch((err) => {
          console.error(`[${PLUGIN_ID}] TUI form reply failed:`, err);
        });
      };

      const triggerCancel = () => {
        void controller.cancel().catch((err) => {
          console.error(`[${PLUGIN_ID}] TUI form cancel failed:`, err);
        });
      };

      useKeyboard((key) => {
        if (key.ctrl && key.name === 's') {
          triggerSubmit();
          return;
        }
        if (key.name === 'tab') {
          const delta = key.shift ? -1 : 1;
          setFocusIndex((i) => (i + delta + totalItems) % totalItems);
          return;
        }
        if (key.name === 'down') {
          setFocusIndex((i) => (i + 1) % totalItems);
          return;
        }
        if (key.name === 'up') {
          setFocusIndex((i) => (i - 1 + totalItems) % totalItems);
          return;
        }

        const idx = focusIndex();
        if (idx < controller.fields.length) {
          const field = controller.fields[idx];
          if (field.options && field.options.length > 0) {
            if (key.name === 'left') {
              cycleOption(field, -1);
            } else if (key.name === 'right' || key.name === 'space') {
              cycleOption(field, 1);
            } else if (key.name === 'return') {
              setFocusIndex((i) => (i + 1) % totalItems);
            }
          }
          return;
        }

        if (key.name === 'return' || key.name === 'space') {
          if (idx === submitIndex) {
            triggerSubmit();
          } else if (idx === cancelIndex) {
            triggerCancel();
          }
        }
      });

      const ACCENT = 'cyan';
      const MUTED = 'gray';
      const BORDER = 'gray';
      const TEXT = 'white';

      return (
        <box flexDirection="column" padding={1} gap={1} width="100%">
          <text fg={ACCENT}>
            <b>{form.title}</b>
          </text>
          <text fg={MUTED}>
            Tab/Arrows: navigate • Left/Right: choose option • Ctrl+S: submit • Esc: cancel
          </text>

          <scrollbox flexDirection="column" maxHeight={26} width="100%">
            <box flexDirection="column" gap={1} width="100%">
              <For each={controller.fields}>
                {(field, idx) => {
                  const isFocused = () => focusIndex() === idx();
                  return (
                    <box
                      flexDirection="column"
                      border={true}
                      borderColor={isFocused() ? ACCENT : BORDER}
                      paddingLeft={1}
                      paddingRight={1}
                      onMouseUp={() => setFocusIndex(idx())}
                    >
                      <text fg={isFocused() ? ACCENT : TEXT}>
                        <b>{field.title ?? field.key}</b>
                        {field.description ? ` — ${field.description}` : ''}
                      </text>

                      {field.options && field.options.length > 0 ? (
                        <box flexDirection="row" gap={1} marginTop={0}>
                          <For each={field.options}>
                            {(opt) => {
                              const isSelected = () => formValues[field.key] === opt.value;
                              return (
                                <box
                                  paddingLeft={1}
                                  paddingRight={1}
                                  backgroundColor={isSelected() ? ACCENT : 'transparent'}
                                  onMouseUp={() => {
                                    setFocusIndex(idx());
                                    updateField(field.key, opt.value);
                                  }}
                                >
                                  <text fg={isSelected() ? 'black' : TEXT}>
                                    {isSelected() ? `● ${opt.label}` : `○ ${opt.label}`}
                                  </text>
                                </box>
                              );
                            }}
                          </For>
                        </box>
                      ) : (
                        <input
                          value={formValues[field.key] ?? ''}
                          placeholder={field.placeholder ?? ''}
                          focused={isFocused()}
                          onInput={(val) => updateField(field.key, val)}
                          onChange={(val) => updateField(field.key, val)}
                          onSubmit={() => setFocusIndex((i) => (i + 1) % totalItems)}
                        />
                      )}
                    </box>
                  );
                }}
              </For>
            </box>
          </scrollbox>

          <box flexDirection="row" gap={2} marginTop={1}>
            <box
              border={true}
              borderColor={focusIndex() === submitIndex ? ACCENT : BORDER}
              paddingLeft={2}
              paddingRight={2}
              onMouseUp={triggerSubmit}
            >
              <text fg={focusIndex() === submitIndex ? ACCENT : TEXT}>
                <b>[ Submit ]</b>
              </text>
            </box>
            <box
              border={true}
              borderColor={focusIndex() === cancelIndex ? ACCENT : BORDER}
              paddingLeft={2}
              paddingRight={2}
              onMouseUp={triggerCancel}
            >
              <text fg={focusIndex() === cancelIndex ? ACCENT : TEXT}>
                [ Cancel ]
              </text>
            </box>
          </box>
        </box>
      );
    },
    () => {
      void controller.cancel().catch((err) => {
        console.error(`[${PLUGIN_ID}] TUI form cancel on close failed:`, err);
      });
    },
  );

  return controller;
}

/**
 * Developer Personalization TUI plugin entrypoint.
 *
 * Listens for `form.created` events belonging to `/preferences setup` and
 * opens a single-screen questionnaire dialog via `ui.dialog.show()`.
 */
export default Plugin.define({
  id: PLUGIN_ID,
  setup(context) {
    const activeForms = new Set<string>();

    const unsubscribe = context.data.on('form.created', (event) => {
      const form = event.data.form;
      if (form.metadata?.purpose !== ONBOARDING_FORM_PURPOSE) return;
      if (activeForms.has(form.id)) return;

      activeForms.add(form.id);
      openOnboardingDialog(context, form, event.location, () => {
        activeForms.delete(form.id);
      });
    });

    return () => {
      unsubscribe();
    };
  },
});
