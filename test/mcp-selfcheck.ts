/**
 * Headless structural self-check for the xcode-readonly MCP frontend.
 *
 * Companion to test/selfcheck.ts (which pins the CORE: tool table, gating,
 * runSpecs, schemas, descriptions). This script pins the MCP FRONTEND: that
 * the standalone server (src/mcp/server.ts) exposes exactly the curated tool
 * set over a real MCP session, and that the protocol-level behavior Goose
 * depends on holds — using the SDK's own Client + InMemoryTransport, so it
 * needs NO Xcode, NO bridge, and NO network:
 *
 *   - classic `initialize` handshake succeeds (the Goose ≥1.63 fallback path)
 *   - the advertised server identity (name/version)
 *   - tools/list: exact names + registration order, all toggles off (core 6)
 *     and all toggles on (12)
 *   - enforcement by omission: no mutating tool can ever appear
 *   - inputSchema shape: every tool has an explicit object schema; arg-less
 *     tools get an EMPTY properties object (the chat-F invariant);
 *     xcode_read declares a required `path`
 *   - the `server/discover` probe gets a proper JSON-RPC -32601 (MethodNotFound)
 *     — the exact response Goose needs to fall back to classic initialize
 *   - input-validation wiring: a schema violation is reported as an ordinary
 *     text result (isError + text), proving the core's zod schemas reach the
 *     server unchanged
 *   - env config resolution (src/mcp/configEnv.ts): defaults, numOr fallback,
 *     flag parsing, `;`-list parsing
 *
 * Run from the plugin root:
 *     npx tsx test/mcp-selfcheck.ts
 *
 * Exits 0 if every check passes, 1 otherwise.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { resolveConfigFromEnv, envFlag } from "../src/mcp/configEnv";
import { buildServer, SERVER_NAME, SERVER_VERSION } from "../src/mcp/server";
import type { ResolvedConfig } from "../src/core/types";

// ── Tiny assertion harness (same conventions as test/selfcheck.ts) ─────────

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

// ── Expected structural invariants (mirrors test/selfcheck.ts pins) ────────

const CORE_6 = [
  "xcode_read",
  "xcode_glob",
  "xcode_grep",
  "xcode_ls",
  "documentation_search",
  "xcode_projects",
];

const EXPECTED_ORDER = [
  ...CORE_6,
  "xcode_list_windows",
  "get_build_log",
  "get_test_list",
  "list_navigator_issues",
  "refresh_file_issues",
  "render_preview",
];

/**
 * Mutating upstream mcpbridge tools (the known list from MAINTENANCE.md /
 * toolSpecs.ts docs). NONE of these may EVER appear in tools/list — the
 * read-only guarantee is structural (enforcement by omission), and this is
 * the Phase 5 confirmation pinned headlessly.
 */
const MUTATING_TOOLS = [
  "XcodeWrite",
  "XcodeUpdate",
  "XcodeMakeDir",
  "XcodeRM",
  "XcodeMV",
  "BuildProject",
  "RunProject",
  "RunAllTests",
  "RunSomeTests",
  "ExecuteSnippet",
];

/** Arg-less tools (explicit empty input schema — the chat-F invariant). */
const ARG_LESS = ["xcode_projects", "xcode_list_windows", "get_build_log", "get_test_list", "list_navigator_issues"];

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    maxReadLines: 400,
    maxResultChars: 12000,
    excludedProjects: [],
    allowedProjects: [],
    enableBuildLog: false,
    enableTestList: false,
    enableNavigatorIssues: false,
    enableRenderPreview: false,
    showWindowTool: false,
    ...overrides,
  };
}

const ALL_ON = makeConfig({
  enableBuildLog: true,
  enableTestList: true,
  enableNavigatorIssues: true,
  enableRenderPreview: true,
  showWindowTool: true,
});

/** Connect a real client to a real server over the in-memory transport. */
async function connectPair(config: ResolvedConfig) {
  const server = await buildServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-selfcheck", version: "0.0.0" }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport); // performs the classic initialize handshake
  return { client, server };
}

async function main(): Promise<void> {
  // ── Env config resolution ────────────────────────────────────────────────

  section("Env config (src/mcp/configEnv.ts)");
  const empty = resolveConfigFromEnv({});
  check(
    "empty env -> plugin defaults (400/12000, toggles off, empty filters)",
    empty.maxReadLines === 400 &&
      empty.maxResultChars === 12000 &&
      !empty.enableBuildLog &&
      !empty.enableTestList &&
      !empty.enableNavigatorIssues &&
      !empty.enableRenderPreview &&
      !empty.showWindowTool &&
      empty.excludedProjects.length === 0 &&
      empty.allowedProjects.length === 0,
    JSON.stringify(empty),
  );
  const parsed = resolveConfigFromEnv({
    XCODE_RO_MAX_READ_LINES: "500",
    XCODE_RO_MAX_RESULT_CHARS: "not-a-number",
    XCODE_RO_ENABLE_BUILD_LOG: "yes",
    XCODE_RO_SHOW_WINDOW_TOOL: "1",
    XCODE_RO_EXCLUDED_PROJECTS: "/Users/x/ProjA;/Users/x/ProjB/ ; ",
    XCODE_RO_ALLOWED_PROJECTS: "",
  });
  check(
    "numeric env honored; unparsable falls back (numOr)",
    parsed.maxReadLines === 500 && parsed.maxResultChars === 12000,
    JSON.stringify(parsed),
  );
  check(
    "flag env parsed (yes/1); unset toggles stay off",
    parsed.enableBuildLog === true &&
      parsed.showWindowTool === true &&
      parsed.enableTestList === false &&
      parsed.enableNavigatorIssues === false &&
      parsed.enableRenderPreview === false,
    JSON.stringify(parsed),
  );
  check(
    "`;`-lists parsed, trimmed (whitespace only), empties dropped",
    // The trailing slash on "/Users/x/ProjB/" is INTENTIONALLY preserved: the
    // env adapter only trims whitespace and drops empties — it never rewrites
    // path semantics. Trailing-slash / .xcodeproj canonicalization is the
    // core's job (canonicalProjectFilterEntry), and the plugin settings UI
    // passes raw entries through untouched too. Both frontends must behave
    // identically here.
    deepEqual(parsed.excludedProjects, ["/Users/x/ProjA", "/Users/x/ProjB/"]) &&
      parsed.allowedProjects.length === 0,
    JSON.stringify(parsed),
  );
  check(
    "envFlag: 1/true/TRUE/on -> true; off/''/unset/garbage -> false",
    envFlag("1") &&
      envFlag("true") &&
      envFlag("TRUE") &&
      envFlag(" on ") &&
      !envFlag("off") &&
      !envFlag("") &&
      !envFlag(undefined) &&
      !envFlag("maybe"),
  );

  // ── Server: all toggles OFF (the default — core 6 only) ─────────────────

  section("MCP server — all toggles off (default)");
  const off = await connectPair(makeConfig());
  try {
    check("initialize handshake succeeds (classic path)", true);
    const info = off.client.getServerVersion();
    check(
      "advertised identity (name/version)",
      info?.name === SERVER_NAME && info?.version === SERVER_VERSION,
      JSON.stringify(info),
    );

    const listed = await off.client.listTools();
    const names = listed.tools.map((t) => t.name);
    check(
      "tools/list -> core 6, exact order",
      deepEqual(names, CORE_6),
      `got [${names.join(", ")}]`,
    );
    check(
      "enforcement by omission: no mutating tool present",
      names.every((n) => !MUTATING_TOOLS.includes(n)),
      `leaked: ${names.filter((n) => MUTATING_TOOLS.includes(n)).join(", ") || "(none)"}`,
    );

    for (const t of listed.tools) {
      const schema = (t.inputSchema ?? {}) as { type?: string; properties?: Record<string, unknown>; required?: string[] };
      check(
        `${t.name}: explicit object inputSchema`,
        schema.type === "object" && typeof schema.properties === "object" && schema.properties !== null,
        JSON.stringify(t.inputSchema),
      );
      check(`${t.name}: non-empty description`, typeof t.description === "string" && t.description.length > 0);
      if (ARG_LESS.includes(t.name)) {
        check(
          `${t.name}: arg-less -> empty properties (chat-F invariant)`,
          deepEqual(Object.keys(schema.properties ?? {}), []),
          JSON.stringify(schema.properties),
        );
      }
    }
    const readTool = listed.tools.find((t) => t.name === "xcode_read");
    const readSchema = (readTool?.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
    check(
      "xcode_read declares required `path`",
      "path" in (readSchema.properties ?? {}) && (readSchema.required ?? []).includes("path"),
      JSON.stringify(readTool?.inputSchema),
    );

    // The Goose ≥1.63 discovery probe: a proper -32601 is the fallback trigger.
    let probeCode: number | undefined;
    let probeRejected = false;
    try {
      await off.client.request({ method: "server/discover", params: {} } as never, z.any());
    } catch (e) {
      probeRejected = true;
      probeCode = typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : undefined;
    }
    check(
      "server/discover probe -> JSON-RPC -32601 (Goose fallback path)",
      probeRejected && probeCode === -32601,
      `rejected=${probeRejected} code=${String(probeCode)}`,
    );

    // Schema wiring: a validation failure is an ordinary text result (the
    // runner/schema pipeline is live). Fails BEFORE any bridge/Xcode call.
    const badCall = await off.client.callTool({ name: "xcode_read", arguments: {} });
    const badText =
      badCall.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n") ?? "";
    check(
      "xcode_read with no path -> validation error as ordinary text result",
      badCall.isError === true && badText.includes("Input validation error") && badText.includes("xcode_read"),
      `isError=${String(badCall.isError)} text=${badText.slice(0, 120)}`,
    );
  } finally {
    await off.client.close();
    await off.server.close();
  }

  // ── Server: all toggles ON (12 tools) ────────────────────────────────────

  section("MCP server — all toggles on");
  const on = await connectPair(ALL_ON);
  try {
    const listed = await on.client.listTools();
    const names = listed.tools.map((t) => t.name);
    check(
      "tools/list -> all 12, exact registration order",
      deepEqual(names, EXPECTED_ORDER),
      `got [${names.join(", ")}]`,
    );
    check(
      "enforcement by omission: no mutating tool present",
      names.every((n) => !MUTATING_TOOLS.includes(n)),
      `leaked: ${names.filter((n) => MUTATING_TOOLS.includes(n)).join(", ") || "(none)"}`,
    );
    for (const gated of ["xcode_list_windows", "get_build_log", "get_test_list", "list_navigator_issues", "refresh_file_issues", "render_preview"]) {
      check(`gated tool present when enabled: ${gated}`, names.includes(gated));
    }
    const globTool = listed.tools.find((t) => t.name === "xcode_glob");
    const globSchema = (globTool?.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
    check(
      "xcode_glob declares required `pattern`",
      "pattern" in (globSchema.properties ?? {}) && (globSchema.required ?? []).includes("pattern"),
      JSON.stringify(globTool?.inputSchema),
    );
    const grepTool = listed.tools.find((t) => t.name === "xcode_grep");
    const grepSchema = (grepTool?.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
    check(
      "xcode_grep: `pattern` required, `path` optional",
      "pattern" in (grepSchema.properties ?? {}) &&
        (grepSchema.required ?? []).includes("pattern") &&
        "path" in (grepSchema.properties ?? {}) &&
        !(grepSchema.required ?? []).includes("path"),
      JSON.stringify(grepTool?.inputSchema),
    );
  } finally {
    await on.client.close();
    await on.server.close();
  }

  // ── Summary ──────────────────────────────────────────────────────────────

  console.log(`\n${"=".repeat(64)}`);
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("MCP SELF-CHECK FAILED");
    process.exit(1);
  } else {
    console.log("MCP SELF-CHECK PASSED — MCP frontend structural invariants intact.");
    console.log("(This does not replace the Phase 5 live matrix: MCP Inspector + real Goose handshake.)");
    process.exit(0);
  }
}

main().catch((e: unknown) => {
  console.error("MCP SELF-CHECK CRASHED:", e);
  process.exit(1);
});