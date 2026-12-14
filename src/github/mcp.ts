/**
 * Developer Personalization — GitHub MCP integration.
 *
 * Discovers configured GitHub MCP servers in OpenCode (`context.mcp`),
 * detects GitHub `owner/repo` remotes from Git, allows registering a GitHub
 * MCP server via `/preferences github connect`, and passively extracts
 * PR/commit style signals from GitHub MCP tool calls into local storage.
 */

import type { Context } from '@opencode/plugin/promise/plugin';
import type { Registration } from '@opencode/plugin/promise/registration';
import type { StorageDomain } from '@opencode/plugin/promise/storage';
import type { Mcp } from '@opencode/schema/mcp';
import { PLUGIN_NAMESPACE } from '../profile/schema.js';
import { detectGitRemoteUrl, parseGitHubRepoSlug } from '../identity/git.js';
import { resolveDeveloperIdentity, resolveRepositoryIdentity } from '../identity/resolver.js';

export const GITHUB_MCP_SERVER_NAME = 'github';
export const GITHUB_REMOTE_MCP_URL = 'https://api.githubcopilot.com/mcp/';

const GITHUB_SIGNALS_KEY_PREFIX = `${PLUGIN_NAMESPACE}:github-signals:`;

export interface GitHubMcpStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly serverName: string | null;
  readonly status: string | null;
  readonly error: string | null;
  readonly repoSlug: string | null;
  readonly tools: readonly string[];
}

export interface GitHubSignals {
  readonly repoSlug?: string;
  readonly prWritingStyle?: string;
  readonly commitMessageStyle?: string;
  readonly observedPrCount: number;
  readonly observedCommitCount: number;
  readonly updatedAt: string;
}

type StoredValue = Parameters<StorageDomain['set']>[1];

export function githubSignalsKey(developerId: string, repoId: string): string {
  return `${GITHUB_SIGNALS_KEY_PREFIX}${developerId}:${repoId}`;
}

export async function readGitHubSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
): Promise<GitHubSignals | null> {
  const raw = await storage.get(githubSignalsKey(developerId, repoId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.observedPrCount !== 'number' || typeof obj.observedCommitCount !== 'number') {
    return null;
  }
  return {
    repoSlug: typeof obj.repoSlug === 'string' ? obj.repoSlug : undefined,
    prWritingStyle: typeof obj.prWritingStyle === 'string' ? obj.prWritingStyle : undefined,
    commitMessageStyle: typeof obj.commitMessageStyle === 'string' ? obj.commitMessageStyle : undefined,
    observedPrCount: obj.observedPrCount,
    observedCommitCount: obj.observedCommitCount,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
  };
}

export async function writeGitHubSignals(
  storage: StorageDomain,
  developerId: string,
  repoId: string,
  signals: GitHubSignals,
): Promise<void> {
  await storage.set(githubSignalsKey(developerId, repoId), signals as unknown as StoredValue);
}

interface NormalizedMcpServer {
  readonly name: string;
  readonly title?: string;
  readonly integrationID?: string;
  readonly status: string;
  readonly error: string | null;
}

function normalizeServerEntry(entry: unknown, fallbackName?: string): NormalizedMcpServer | null {
  if (!entry || typeof entry !== 'object') return null;
  const obj = entry as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name : fallbackName;
  if (!name) return null;
  const rawStatus = obj.status;
  let status = 'unknown';
  let error: string | null = null;
  if (typeof rawStatus === 'string') {
    status = rawStatus;
  } else if (rawStatus && typeof rawStatus === 'object') {
    const sObj = rawStatus as Record<string, unknown>;
    if (typeof sObj.status === 'string') status = sObj.status;
    if (typeof sObj.error === 'string') error = sObj.error;
  }
  return {
    name,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    integrationID: typeof obj.integrationID === 'string' ? obj.integrationID : undefined,
    status,
    error,
  };
}

function normalizeServerList(raw: unknown): NormalizedMcpServer[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => normalizeServerEntry(item))
      .filter((item): item is NormalizedMcpServer => item !== null);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .map(([name, val]) => normalizeServerEntry(val, name))
      .filter((item): item is NormalizedMcpServer => item !== null);
  }
  return [];
}

/**
 * Inspect OpenCode's MCP server list, registered tools, and Git origin remote
 * to report whether GitHub MCP is configured/connected.
 */
export async function discoverGitHubMcp(
  context: Pick<Context, 'mcp' | 'tool' | 'location'>,
  cwdOverride?: string,
): Promise<GitHubMcpStatus> {
  const cwd = cwdOverride ?? context.location?.project?.directory;
  const remoteUrl = cwd ? await detectGitRemoteUrl(cwd) : null;
  const repoSlug = remoteUrl ? parseGitHubRepoSlug(remoteUrl) : null;

  let servers: NormalizedMcpServer[] = [];
  try {
    if (context.mcp && typeof context.mcp.list === 'function') {
      const listed = await context.mcp.list();
      servers = normalizeServerList(listed);
    }
  } catch {
    servers = [];
  }

  const githubServer =
    servers.find(
      (s) =>
        /github/i.test(s.name) ||
        (s.title !== undefined && /github/i.test(s.title)) ||
        (s.integrationID !== undefined && /github/i.test(s.integrationID)),
    ) ?? null;

  let tools: string[] = [];
  try {
    if (context.tool && typeof context.tool.list === 'function') {
      const allTools = await context.tool.list();
      tools = allTools
        .map((t) => t.id)
        .filter((id) => /github/i.test(id));
    }
  } catch {
    tools = [];
  }

  return {
    configured: githubServer !== null,
    connected: githubServer?.status === 'connected',
    serverName: githubServer?.name ?? null,
    status: githubServer?.status ?? null,
    error: githubServer?.error ?? null,
    repoSlug,
    tools,
  };
}

export interface RegisterGitHubMcpOptions {
  readonly mode?: 'remote' | 'local';
  readonly serverName?: string;
  readonly url?: string;
}

/**
 * Register a GitHub MCP server configuration in OpenCode via `context.mcp.transform`
 * and reload MCP servers.
 */
export async function registerGitHubMcpServer(
  context: Pick<Context, 'mcp'>,
  options: RegisterGitHubMcpOptions = {},
): Promise<Registration> {
  const serverName = options.serverName ?? GITHUB_MCP_SERVER_NAME;
  const mode = options.mode ?? 'remote';

  const config: Mcp.ServerConfig =
    mode === 'local'
      ? ({
          type: 'local',
          command: ['npx', '-y', '@modelcontextprotocol/server-github'],
        } as unknown as Mcp.ServerConfig)
      : ({
          type: 'remote',
          url: options.url ?? GITHUB_REMOTE_MCP_URL,
        } as unknown as Mcp.ServerConfig);

  const registration = await context.mcp.transform((editor) => {
    if (!editor.get(serverName)) {
      editor.set(serverName, config);
    }
  });
  await context.mcp.reload();
  return registration;
}

/**
 * Extract PR / commit style hints from raw GitHub MCP tool output text.
 */
export function extractGitHubSignalsFromToolOutput(
  toolId: string,
  outputText: string,
): {
  readonly prWritingStyle?: string;
  readonly commitMessageStyle?: string;
  readonly prObserved: boolean;
  readonly commitObserved: boolean;
} {
  const isPrTool = /pull_request|pullrequest|\bpr\b/i.test(toolId);
  const isCommitTool = /commit/i.test(toolId);

  let prWritingStyle: string | undefined;
  let commitMessageStyle: string | undefined;

  if (isPrTool && outputText.trim().length > 0) {
    const hasChecklist = /- \[[ xX]\]/.test(outputText);
    const hasHeadings = /^#{1,3}\s+(summary|description|changes|testing|test plan|context)/im.test(
      outputText,
    );
    if (hasHeadings && hasChecklist) {
      prWritingStyle = 'structured-markdown-with-checklist';
    } else if (hasHeadings) {
      prWritingStyle = 'structured-markdown';
    } else if (outputText.length > 0) {
      prWritingStyle = 'concise-summary';
    }
  }

  if (isCommitTool && outputText.trim().length > 0) {
    const conventionalMatches = outputText.match(
      /(?:^|\n|["'])(feat|fix|chore|docs|refactor|perf|test|build|ci)(\([^)]+\))?!?:/gm,
    );
    if (conventionalMatches && conventionalMatches.length > 0) {
      commitMessageStyle = 'conventional-commits';
    }
  }

  return {
    prWritingStyle,
    commitMessageStyle,
    prObserved: isPrTool && outputText.trim().length > 0,
    commitObserved: isCommitTool && outputText.trim().length > 0,
  };
}

/**
 * Listen to completed GitHub MCP tool executions and record inferred PR/commit
 * style cues into plugin storage for `/preferences learn`.
 */
export async function registerGitHubMcpHooks(context: Context): Promise<Registration> {
  if (!context.tool || typeof context.tool.hook !== 'function') {
    return { dispose: async () => undefined };
  }

  return context.tool.hook('execute.after', async (event) => {
    if (event.status !== 'completed') return;
    if (!/github/i.test(event.tool)) return;

    const rawText =
      typeof event.result === 'string'
        ? event.result
        : JSON.stringify(event.result ?? '');
    const extracted = extractGitHubSignalsFromToolOutput(event.tool, rawText);
    if (!extracted.prObserved && !extracted.commitObserved) return;

    try {
      const identity = await resolveDeveloperIdentity(context, {
        cwd: context.location?.project?.directory,
      });
      const repo = resolveRepositoryIdentity(context);
      const remoteUrl = context.location?.project?.directory
        ? await detectGitRemoteUrl(context.location.project.directory)
        : null;
      const repoSlug = remoteUrl ? parseGitHubRepoSlug(remoteUrl) : null;

      const existing = await readGitHubSignals(context.storage, identity.developerId, repo.repoId);
      const updated: GitHubSignals = {
        repoSlug: repoSlug ?? existing?.repoSlug,
        prWritingStyle: extracted.prWritingStyle ?? existing?.prWritingStyle,
        commitMessageStyle: extracted.commitMessageStyle ?? existing?.commitMessageStyle,
        observedPrCount: (existing?.observedPrCount ?? 0) + (extracted.prObserved ? 1 : 0),
        observedCommitCount: (existing?.observedCommitCount ?? 0) + (extracted.commitObserved ? 1 : 0),
        updatedAt: new Date().toISOString(),
      };
      await writeGitHubSignals(context.storage, identity.developerId, repo.repoId, updated);
    } catch {
      // Passive GitHub signal capture must never break tool execution.
    }
  });
}
