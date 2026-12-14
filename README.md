# Developer Personalization

OpenCode plugin for developer personalization: a global developer profile with
repository-specific overrides. Automatically injects your saved preferences
into every AI request as context, and provides slash commands to manage them.

## Development status

All planned stages (0–6) are implemented and tested:

| Stage | Feature | Status |
|-------|---------|--------|
| 0 | Project scaffold — npm package, TypeScript build, plugin registration | ✅ Complete |
| 1 | Profile schema + storage (global + repo overrides) | ✅ Complete |
| 2 | Developer identity detection (Git + manual fallback) | ✅ Complete |
| 3 | Automatic profile loading + context injection | ✅ Complete |
| 4 | Preference commands + onboarding | ✅ Complete |
| 5 | History-based preference learning (`/preferences learn`) | ✅ Complete |
| 6 | GitHub MCP integration (`/preferences github`) | ✅ Complete |

## What it does

When OpenCode processes an AI request, the plugin:

1. Detects your developer identity (Git `user.email` → `user.name` → manual → fallback).
2. Detects the current repository from OpenCode's project context.
3. Loads your effective personalization profile (global preferences merged with
   repository-specific overrides).
4. Injects a structured preference instruction into the AI context, covering:
   - Communication language
   - Explanation depth
   - Tone
   - Coding conventions
   - Comment style
   - Documentation style
   - Commit message style
   - PR writing style

Personal preferences are guidance only — they never override mandatory
repository standards, project rules, or explicit user instructions.

## Installation

### Registering locally with OpenCode (recommended for local development)

Build the plugin and add its local path (as a `file:///` URI) to your global
OpenCode config (`~/.config/opencode/opencode.json`):

```sh
npm install
npm run build
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "file:///C:/path/to/Custom_PlugIn2"
  ]
}
```

Then run `opencode reload` (or restart OpenCode).

### From a local tarball

```sh
# In the plugin directory:
npm pack

# In another project:
npm install /path/to/developer-personalization-0.0.1.tgz
```

### From npm (when published)

```sh
npm install -g developer-personalization
opencode plugin add developer-personalization
```

## Commands

All commands are registered under the single `preferences` command. Subcommands
are specified as the first argument:

### `/preferences setup`

Interactive onboarding (or editing an existing profile) via a TUI form. Asks for:

- Developer identity (shown when Git identity is unavailable, e.g. outside a Git repository)
- Communication language (e.g. `en`, `es`, `de`)
- Explanation depth (`brief`, `medium`, `detailed`)
- Tone (e.g. `professional`, `friendly`, `direct`)
- Coding conventions (comma-separated)
- Comment style
- Documentation style
- Commit message style
- PR writing style

Your Git identity (`user.email` → `user.name`) is used by default when inside a Git
repository. If Git identity is unavailable, you can enter a manual identity in the
form or via `/preferences update identity=<name>`.

### `/preferences show`

Displays your effective personalization profile, clearly distinguishing:

- **Global preferences** — apply to all repositories
- **Repository overrides** — apply only to the current repository
- **Effective profile** — what is actually injected into AI requests

### `/preferences update`

Update individual preferences without replacing the entire profile:

```sh
/preferences update language=es tone=friendly
/preferences update codingConventions=prettier,2-space-indent repo=true
/preferences update identity=alice@example.com
/preferences update identity=clear
```

Add `repo=true` to update repository-specific overrides instead of the global
profile.

### `/preferences learn`

Analyzes your local Git commit history, repository configs/source files, session
prompt/edit signals, and observed GitHub MCP data to infer coding, comment,
documentation, commit, and PR preferences:

```sh
/preferences learn
/preferences learn preview=true
/preferences learn repo=true overwrite=true
```

By default, existing manually set fields are preserved unless `overwrite=true` is passed.

### `/preferences github`

Inspects detected GitHub `origin` remote (`owner/repo`), OpenCode GitHub MCP server
status/tools, and observed PR/commit style signals:

```sh
/preferences github
/preferences github connect
/preferences github connect mode=local
```

### `/preferences reset`

Reset your global profile or repository overrides. Requires confirmation:

```sh
/preferences reset scope=global confirm=true
/preferences reset scope=repo confirm=true
```

## Preference priority

When resolving preferences for an AI request, the following priority applies
(higher wins):

1. System/developer/security constraints
2. Mandatory repository/project rules and technical conventions
3. Explicit current user instructions (unless they conflict with mandatory rules)
4. **Saved personal preferences** (this plugin)
5. AI defaults

Personal preferences from this plugin always yield to mandatory repository
standards and explicit user instructions.

## Storage and privacy

- All profile data is stored **locally** in OpenCode's plugin storage.
- Profiles are **never written into the shared repository** or any remote
  service.
- Storage keys are namespaced by developer identity and repository identity
  (e.g. `developer-personalization:profile:global:alice@example.com`).
- Storage is **not** automatically isolated by repository — the plugin
  explicitly includes the repository identity in storage keys.

## Project separation

This project is maintained completely separate from VoiceOps.

## Build & Test

```sh
npm install
npm run build     # tsc + build-tui -> dist/
npm run typecheck # tsc --noEmit
npm test          # compile & run unit tests
```

## Known limitations

- Requires Node.js >=20 (tested on Node 20.20.1). The `@opencode/plugin`
  dependency targets Node >=22 but has no `engines` field and works on Node 20
  in this environment.
- Command naming convention (`preferences` with subcommand dispatch) follows
  the verified OpenCode `CommandDefinition.name` API. If OpenCode changes its
  slash-command parsing, command names may need adjustment.
- GitHub MCP authentication (OAuth or `GITHUB_PERSONAL_ACCESS_TOKEN`) must still be
  completed in OpenCode when connecting a GitHub MCP server.

## License

MIT
