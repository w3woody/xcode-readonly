/**
 * Model-facing tool surface -> upstream `xcrun mcpbridge` mapping.
 *
 * ⚠ SCHEMA DRIFT: Apple may rename parameters between Xcode point releases.
 * This file is the single place to update when that happens. To inspect the
 * tool list + input schemas of YOUR installed Xcode:
 *
 *   - MCP Inspector: Transport STDIO, Command /usr/bin/xcrun, Arguments mcpbridge
 *     -> invoke tools/list and compare `inputSchema.properties` per tool; or
 *   - https://github.com/farkasseb/xcrun-mcpbridge-tools-list
 *     (raw tools/list captures versioned per Xcode release)
 *
 * At runtime, src/bridge.ts `mapArgs()` resolves each model-facing argument
 * name against the LIVE upstream schema using the alias table below, and
 * produces a self-diagnosing error (listing the actual parameter names) when
 * nothing matches — so drift fails loudly and fixably instead of silently.
 */

/**
 * Send canonical absolute paths upstream — punch-list TASK 5 (chat J) makes
 * this the deliberate addressing scheme rather than a guess: Xcode's file
 * tools RETURN "project structure" paths (relative to the directory
 * containing the project folder) but ACCEPT absolute paths that map into the
 * project (verified live: the chat-D diagnostic read; every read in chats
 * E–J), and the plugin re-absolutises result paths against the open
 * projects' directories (src/pathGuard.ts), so result→argument round-trips
 * are structural, not luck. If a future Xcode version's file tools reject
 * absolute paths instead, flip this to false (the provider then strips the
 * project-dir prefix before forwarding).
 */
export const SEND_ABSOLUTE_PATHS = true;

/**
 * Candidate upstream parameter names per model-facing argument.
 * Exact matches always win; these are tried in order.
 */
export const ARG_ALIASES: Record<string, string[]> = {
  path: [
    "path",
    "filePath",
    "file_path",
    "relativePath",
    "relative_path",
    "location",
    "file",
    "fileName",
  ],
  pattern: [
    "pattern",
    "query",
    "regex",
    "searchPattern",
    "search_pattern",
    "glob",
    "globPattern",
    "term",
  ],
  query: [
    "query",
    "question",
    "text",
    "searchQuery",
    "search_query",
    "keyword",
    "searchTerm",
    "prompt",
  ],
};

/** Resolve a model-facing argument name to the upstream parameter name. */
export function resolveArg(modelArg: string, upstreamProps: string[]): string | null {
  if (upstreamProps.includes(modelArg)) return modelArg;
  for (const alias of ARG_ALIASES[modelArg] ?? []) {
    if (upstreamProps.includes(alias)) return alias;
  }
  return null;
}
