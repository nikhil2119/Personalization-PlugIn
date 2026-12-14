/**
 * Developer Personalization — GitHub MCP integration public API.
 */

export {
  GITHUB_MCP_SERVER_NAME,
  GITHUB_REMOTE_MCP_URL,
  githubSignalsKey,
  readGitHubSignals,
  writeGitHubSignals,
  discoverGitHubMcp,
  registerGitHubMcpServer,
  extractGitHubSignalsFromToolOutput,
  registerGitHubMcpHooks,
  type GitHubMcpStatus,
  type GitHubSignals,
  type RegisterGitHubMcpOptions,
} from './mcp.js';
