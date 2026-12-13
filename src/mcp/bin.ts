#!/usr/bin/env node
/**
 * Stand-alone MCP server executable — the package's `bin` entry.
 *
 * Phase 4 packaging. src/mcp/server.ts guards auto-start behind
 * `require.main === module`, so importing that module has NO side effects
 * (the headless tests and any embedder rely on this). This wrapper is the
 * one place that DOES start the server: it calls `main()` explicitly, with
 * the same fatal-error handling as the guard (stderr + exit 1), so behavior
 * is identical whether the module is executed directly
 * (`node dist/mcp/server.js`, `npx tsx src/mcp/server.ts`) or through the
 * installed bin (`xcode-readonly`, or
 * `goose mcp add xcode-readonly -- node .../dist/mcp/bin.js`).
 *
 * The shebang on line 1 is preserved verbatim by tsc (verified against the
 * installed compiler: the emitter re-emits a leading shebang raw —
 * getShebang → writeComment → writer.writeComment = writeText), so the
 * compiled dist/mcp/bin.js is directly executable. The build verification
 * step (`head -1 dist/mcp/bin.js`) pins this.
 *
 * stdout carries JSON-RPC ONLY (parity invariant — all diagnostics go to
 * stderr; set XCODE_RO_DEBUG=1 for runner status + a config dump). Env
 * config: see src/mcp/configEnv.ts and the README env-var table.
 */
import { main } from "./server";

main().catch((e: unknown) => {
  process.stderr.write(
    `[xcode-readonly] fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  process.exit(1);
});