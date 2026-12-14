import { Plugin } from '@opencode/plugin';
import type { Registration } from '@opencode/plugin/promise/registration';
import { registerProfileInjection } from './context/injection.js';
import { registerPreferencesCommands } from './commands/index.js';
import { registerLearningHooks } from './learning/index.js';
import { registerGitHubMcpHooks } from './github/index.js';

export const PLUGIN_ID = 'developer-personalization';

/**
 * Developer Personalization OpenCode plugin.
 *
 * On every AI request, automatically loads the developer's effective
 * personalization profile (global + repository overrides) and injects a
 * structured preference instruction into the AI context. Also registers
 * slash commands for profile management, history-based preference learning,
 * and GitHub MCP integration:
 *   /preferences setup   — interactive onboarding / editing
 *   /preferences show    — display effective profile
 *   /preferences update  — update selected preferences (or manual identity)
 *   /preferences learn   — infer preferences from Git, repo, session & GitHub MCP
 *   /preferences github  — inspect or register GitHub MCP integration
 *   /preferences reset   — reset global profile or repo overrides
 */
export default Plugin.define({
  id: PLUGIN_ID,
  async setup(context) {
    console.log(`[${PLUGIN_ID}] plugin initialized`);
    console.log(`[${PLUGIN_ID}] detected OpenCode version: ${context.app.version}`);

    // Wire automatic profile loading + context injection.
    const injectionRegistration: Registration = await registerProfileInjection(context);

    // Wire preference commands.
    const commandRegistrations: Registration[] = await registerPreferencesCommands(context);

    // Wire passive session learning and GitHub MCP tool observation hooks.
    const learningRegistration: Registration = await registerLearningHooks(context);
    const githubRegistration: Registration = await registerGitHubMcpHooks(context);

    const allRegistrations: Registration[] = [
      injectionRegistration,
      ...commandRegistrations,
      learningRegistration,
      githubRegistration,
    ];

    return async () => {
      await Promise.all(allRegistrations.map((r) => r.dispose()));
    };
  },
});
