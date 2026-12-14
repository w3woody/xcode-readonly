import { createRunner } from "../core/runner";
import { selectTools } from "../core/toolSpecs";
import type { ResolvedConfig } from "../core/types";
import { envFlag, resolveConfigFromEnv } from "./configEnv";

/**
 * Standalone stdio MCP server frontend — the Goose-facing entry point.
 *
 * One package, two entry points, shared client-agnostic core (the settled
 * Plan A architecture): this file is the MCP twin of src/toolsProvider.ts.
 * Both frontends consume the SAME curated tool table (src/core/toolSpecs.ts)
 * and the SAME execution engine (src/core/runner.ts), so the read-only
 * guarantee (enforcement by omission), path scoping, tab routing, fan-out,
 * source labeling, truncation, and every pinned wording are inherited
 * byte-for-byte — the security-critical curation is never forked.
 *
 * Frontend parity decisions (settled, see handoff §1):
 *   - Tool errors are returned as ORDINARY text content (the runner returns
 *     "Error: …" strings and never throws) — MCP `isError` is deliberately
 *     NOT used, exactly as in the LM Studio frontend.
 *   - Truncation wording is LM Studio's verbatim ("raise 'Max read lines' in
 *     the plugin settings") — not branched for Goose.
 *
 * Discovery probe: no custom `server/discover` interception. The SDK's
 * Protocol answers any method without a registered handler (and no
 * fallbackRequestHandler — McpServer sets none) with a proper JSON-RPC
 * -32601 error, which is exactly what Goose ≥1.63 needs to fall back to
 * classic `initialize`. Verified at source level (protocol.js `_onrequest`
 * → ErrorCode.MethodNotFound) and pinned by test/mcp-selfcheck.ts.
 *
 * Import style: the SDK is imported DYNAMICALLY (the pattern src/bridge.ts
 * already uses, type-check-clean under module: NodeNext). The SDK's types
 * resolve through its ESM entry while the runtime resolves via the package's
 * "require" condition to dist/cjs — a dynamic import is the sanctioned
 * CJS→ESM interop shape, and this package stays CommonJS.
 *
 * stdout carries JSON-RPC ONLY. Diagnostics (XCODE_RO_DEBUG=1) go to stderr.
 */

/** Advertised MCP server identity (keep SERVER_VERSION in sync with package.json). */
export const SERVER_NAME = "xcode-readonly";
export const SERVER_VERSION = "1.0.1";

/** Optional runner status sink (LM Studio parity: progress reporting). */
export interface RunnerCtx {
  status?: (s: string) => void;
}

/**
 * Build an McpServer with the curated tool set registered for `config`.
 *
 * Registration mirrors src/toolsProvider.ts exactly:
 *   - `selectTools(config)` — the enforcement-by-omission filter (a disabled
 *     feature's tool is ABSENT from the list, never merely refused).
 *   - `spec.description(config)` — the same config-interpolated descriptions.
 *   - The same execution split: `runSpec` → runner.run pipeline;
 *     `isProjectsReport` → the xcode_projects boundary report.
 *
 * `registerTool` (not the frozen/deprecated `tool()` overload) is used: both
 * funnel into the identical `_createRegisteredTool` path in SDK 1.32.2, but
 * registerTool is the living API. `inputSchema` is ALWAYS passed — `{}` for
 * arg-less tools — preserving the chat-F invariant (every tool gets an
 * explicit, possibly-empty, input schema; the SDK then always invokes the
 * handler with `(args, extra)`).
 */
export async function buildServer(config: ResolvedConfig, ctx: RunnerCtx = {}) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");

  const runner = createRunner(config);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  for (const spec of selectTools(config)) {
    const { name, parameters } = spec;
    const description = spec.description(config);
    const isProjectsReport = spec.isProjectsReport === true;
    const runSpec = spec.runSpec;

    server.registerTool(name, { description, inputSchema: parameters }, async (args) => {
      // The runner never throws (it returns "Error: …" strings — every
      // failure path is a caught exception turned into text), so results
      // flatten to ordinary text content with no isError: exact LM Studio
      // parity, including the settled decision NOT to surface errors via
      // MCP isError.
      const out = isProjectsReport
        ? await runner.runProjectsReport(ctx)
        : await runner.run(runSpec!, args, ctx);
      return { content: [{ type: "text" as const, text: out }] };
    });
  }

  return server;
}

/**
 * stdio entry point: env config → buildServer → StdioServerTransport.
 *
 * With XCODE_RO_DEBUG=1 the resolved config and the selected tool list are
 * dumped to stderr at startup, and the runner's status messages stream there.
 *
 * Lifecycle: `connect` resolves once the transport is listening; the process
 * then lives as long as the client keeps the stdio pipes open. When the
 * client closes them (Goose shutdown), stdin hits EOF, the transport closes,
 * and the event loop drains — the process exits naturally.
 */
export async function main(): Promise<void> {
  const config = resolveConfigFromEnv();
  const debug = envFlag(process.env.XCODE_RO_DEBUG);
  const ctx: RunnerCtx = debug
    ? { status: (s) => process.stderr.write(`[xcode-readonly] ${s}\n`) }
    : {};

  if (debug) {
    process.stderr.write(`[xcode-readonly] config: ${JSON.stringify(config)}\n`);
    process.stderr.write(
      `[xcode-readonly] tools: ${selectTools(config).map((t) => t.name).join(", ")}\n`,
    );
  }

  const server = await buildServer(config, ctx);

  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  await server.connect(new StdioServerTransport());
}

// Direct execution (`node dist/mcp/server.js`, `npx tsx src/mcp/server.ts`):
// start the server. Importing this module (tests, Phase 4 bin wrapper) does
// NOT auto-start.
if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(
      `[xcode-readonly] fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
    );
    process.exit(1);
  });
}