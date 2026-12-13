/**
 * Headless structural self-check for the xcode-readonly core.
 *
 * This is NOT the full TESTING.md suite. TESTING.md is an integration test:
 * every check drives a real tool call through the plugin into the live Xcode
 * bridge and diffs the result against a pinned baseline. That needs Xcode
 * running and a client that can call the tools.
 *
 * This script verifies the STRUCTURAL invariants that need no Xcode and no
 * client — the things a refactor can break silently:
 *   - the curated tool list, its names, and its registration order
 *   - enforcement-by-omission gating (which tools are core vs toggle-gated)
 *   - selectTools behavior for several toggle configurations
 *   - the runSpec mapping of each tool onto its upstream mcpbridge tool
 *   - the parameter schemas (including the chat-F `parameters: {}` fix)
 *   - description shape (single-line, trimmed) and the config interpolation
 *   - pathGuard's structure-path resolution (defect F1 fix pins — temp
 *     filesystem fixtures, no Xcode)
 *
 * It deliberately imports ONLY the client-agnostic core (src/core/*) and the
 * pure path-guard module (src/pathGuard.ts — node builtins only), never
 * @lmstudio/sdk and never the Xcode bridge, so it runs anywhere Node runs.
 *
 * Run from the plugin root:
 *     npx tsx test/selfcheck.ts
 *
 * Exits 0 if every check passes, 1 otherwise.
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_SPECS, selectTools } from "../src/core/toolSpecs";
import {
  assertScopedPath,
  canonicalProjectDir,
  PathError,
  projectDirsFromWindows,
  structureNameFromWorkspace,
} from "../src/pathGuard";
import type { ResolvedConfig, RunSpec, ToggleKey } from "../src/core/types";

// ── Tiny assertion harness ─────────────────────────────────────────────────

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

/** Order-insensitive deep equality for the plain objects/arrays used here. */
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

// ── Expected structural invariants (pin the pre-refactor behavior) ─────────

const EXPECTED_ORDER = [
  "xcode_read",
  "xcode_glob",
  "xcode_grep",
  "xcode_ls",
  "documentation_search",
  "xcode_projects",
  "xcode_list_windows",
  "get_build_log",
  "get_test_list",
  "list_navigator_issues",
  "refresh_file_issues",
  "render_preview",
];

const EXPECTED_GATED: Record<string, ToggleKey | undefined> = {
  xcode_read: undefined,
  xcode_glob: undefined,
  xcode_grep: undefined,
  xcode_ls: undefined,
  documentation_search: undefined,
  xcode_projects: undefined,
  xcode_list_windows: "showWindowTool",
  get_build_log: "enableBuildLog",
  get_test_list: "enableTestList",
  list_navigator_issues: "enableNavigatorIssues",
  refresh_file_issues: "enableNavigatorIssues",
  render_preview: "enableRenderPreview",
};

const EXPECTED_RUNSPEC: Record<string, RunSpec | undefined> = {
  xcode_read: { upstream: "XcodeRead", pathArgs: ["path"], lineCapped: true, labelSource: true },
  xcode_glob: { upstream: "XcodeGlob", fanOut: true, labelSource: true },
  xcode_grep: {
    upstream: "XcodeGrep",
    pathArgs: ["path"],
    defaultPathToRoot: true,
    fanOut: true,
    labelSource: true,
  },
  xcode_ls: {
    upstream: "XcodeLS",
    pathArgs: ["path"],
    defaultPathToRoot: true,
    fanOut: true,
    labelSource: true,
  },
  documentation_search: { upstream: "DocumentationSearch" },
  xcode_projects: undefined, // custom execution (isProjectsReport), no runSpec
  xcode_list_windows: { upstream: "XcodeListWindows" },
  get_build_log: { upstream: "GetBuildLog", labelSource: true },
  get_test_list: { upstream: "GetTestList", labelSource: true },
  list_navigator_issues: { upstream: "XcodeListNavigatorIssues", labelSource: true },
  refresh_file_issues: { upstream: "XcodeRefreshCodeIssuesInFile", pathArgs: ["path"], labelSource: true },
  render_preview: { upstream: "RenderPreview", pathArgs: ["path"], labelSource: true },
};

const EXPECTED_PARAM_KEYS: Record<string, string[]> = {
  xcode_read: ["path"],
  xcode_glob: ["pattern"],
  xcode_grep: ["pattern", "path"],
  xcode_ls: ["path"],
  documentation_search: ["query"],
  xcode_projects: [],
  xcode_list_windows: [],
  get_build_log: [],
  get_test_list: [],
  list_navigator_issues: [],
  refresh_file_issues: ["path"],
  render_preview: ["path"],
};

const EXPECTED_DESCRIPTION_PHRASES: Record<string, string> = {
  xcode_read: "Read a text file from an open Xcode project",
  xcode_glob: "Find project files whose paths match a glob pattern",
  xcode_grep: "Search file contents",
  xcode_ls: "List directory entries",
  documentation_search: "developer documentation",
  xcode_projects: "List the Xcode projects currently open",
  xcode_list_windows: "List open Xcode windows/tabs",
  get_build_log: "Return the most recent build log",
  get_test_list: "does NOT run tests",
  list_navigator_issues: "List current Issue Navigator diagnostics",
  refresh_file_issues: "Re-run diagnostics for one file",
  render_preview: "Render a SwiftUI view file to a PNG preview image",
};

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

// ── Checks ─────────────────────────────────────────────────────────────────

section("Tool list & order");
check("exactly 12 tools", TOOL_SPECS.length === 12, `got ${TOOL_SPECS.length}`);
const actualOrder = TOOL_SPECS.map((t) => t.name);
check(
  "names in expected registration order",
  deepEqual(actualOrder, EXPECTED_ORDER),
  `got [${actualOrder.join(", ")}]`,
);

section("Enforcement by omission (gating)");
for (const spec of TOOL_SPECS) {
  const expected = EXPECTED_GATED[spec.name];
  check(
    `${spec.name} -> ${expected === undefined ? "core (no gate)" : `gated by ${expected}`}`,
    spec.gatedBy === expected,
    `got gatedBy=${String(spec.gatedBy)}`,
  );
}

section("selectTools");
const coreOnly = selectTools(makeConfig());
check(
  "all toggles off -> core 6 only",
  deepEqual(coreOnly.map((t) => t.name), EXPECTED_ORDER.slice(0, 6)),
  `got [${coreOnly.map((t) => t.name).join(", ")}]`,
);
const allOn = selectTools(
  makeConfig({
    enableBuildLog: true,
    enableTestList: true,
    enableNavigatorIssues: true,
    enableRenderPreview: true,
    showWindowTool: true,
  }),
);
check(
  "all toggles on -> all 12",
  deepEqual(allOn.map((t) => t.name), EXPECTED_ORDER),
  `got ${allOn.length} tools: [${allOn.map((t) => t.name).join(", ")}]`,
);
const navOnly = selectTools(makeConfig({ enableNavigatorIssues: true }));
check(
  "only enableNavigatorIssues -> core 6 + 2 navigator tools",
  deepEqual(navOnly.map((t) => t.name), [
    ...EXPECTED_ORDER.slice(0, 6),
    "list_navigator_issues",
    "refresh_file_issues",
  ]),
  `got [${navOnly.map((t) => t.name).join(", ")}]`,
);
const windowOnly = selectTools(makeConfig({ showWindowTool: true }));
check(
  "only showWindowTool -> core 6 + xcode_list_windows",
  deepEqual(windowOnly.map((t) => t.name), [...EXPECTED_ORDER.slice(0, 6), "xcode_list_windows"]),
  `got [${windowOnly.map((t) => t.name).join(", ")}]`,
);

section("runSpec mappings");
for (const spec of TOOL_SPECS) {
  if (spec.name === "xcode_projects") {
    check(
      "xcode_projects isProjectsReport (no runSpec)",
      spec.isProjectsReport === true && spec.runSpec === undefined,
      `isProjectsReport=${String(spec.isProjectsReport)} runSpec=${JSON.stringify(spec.runSpec)}`,
    );
    continue;
  }
  check(
    `${spec.name} runSpec`,
    deepEqual(spec.runSpec, EXPECTED_RUNSPEC[spec.name]),
    `got ${JSON.stringify(spec.runSpec)} expected ${JSON.stringify(EXPECTED_RUNSPEC[spec.name])}`,
  );
}

section("Parameter schemas (chat-F: arg-less tools must be {})");
for (const spec of TOOL_SPECS) {
  const expected = [...EXPECTED_PARAM_KEYS[spec.name]].sort();
  const actual = Object.keys(spec.parameters).sort();
  check(
    `${spec.name} params [${expected.join(", ") || "(none)"}]`,
    deepEqual(actual, expected),
    `got [${actual.join(", ")}]`,
  );
}

section("Descriptions");
const defaultConfig = makeConfig();
for (const spec of TOOL_SPECS) {
  const desc = spec.description(defaultConfig);
  check(`${spec.name} single-line`, !desc.includes("\n"));
  check(`${spec.name} trimmed`, desc === desc.trim());
  const phrase = EXPECTED_DESCRIPTION_PHRASES[spec.name];
  check(`${spec.name} contains key phrase`, desc.includes(phrase), `missing "${phrase}"`);
}
const readSpec = TOOL_SPECS.find((t) => t.name === "xcode_read")!;
check(
  "xcode_read interpolates default caps (400/12000)",
  readSpec.description(defaultConfig).includes("Results are capped (400 lines / 12000 chars)"),
);
check(
  "xcode_read caps are config-driven (500)",
  readSpec
    .description(makeConfig({ maxReadLines: 500 }))
    .includes("Results are capped (500 lines / 12000 chars)"),
);

// ── pathGuard: Xcode structure-path resolution (defect F1 fix, option A2) ──
//
// Temp-fixture replicas of the two real layouts (handoff §2):
//   testapp style — project name ('TestApp') ≠ containing-dir basename
//     ('testapp-ios-app'):  root/repo/testapp-ios-app/TestApp.xcodeproj, with
//     source under TestApp/Sound ID/… and a nested TestApp/TestApp deps dir.
//     NOTE: the nested TestApp/TestApp dir is SYNTHETIC — it does NOT exist in
//     the real testapp tree (handoff §2 layout correction, session 4 cont. 3;
//     probe-verified). It exists solely to pin the A2 tie-break: when BOTH
//     readings of an input exist on disk, the existing bases win over the
//     strip candidate. In the REAL tree `TestApp/TestApp` has a single on-disk
//     reading and resolves Xcode-faithfully via the strip candidate.
//   Hollins style — project name == containing-dir basename (the layout the
//     chat-D parent-base fix covers): root/repo/HollinsWeb2/Hollins Orders/
//     Hollins Orders.xcodeproj with Network/Authenticate/TokenStore.swift.
// The dirs/structureNames are derived EXACTLY as src/core/runner.ts does
// (projectDirsFromWindows + structureNameFromWorkspace, first-occurrence
// order), so the pins exercise the production wiring, not a reimplementation.

section("pathGuard: structure-path resolution (defect F1 fix, A2)");

/** assertScopedPath without throwing — a throw becomes a printable value. */
function tryScoped(
  input: string,
  dirs: string[],
  blocked: string[],
  names: (string | null)[],
): string {
  try {
    return assertScopedPath(input, dirs, blocked, names);
  } catch (e) {
    const kind = e instanceof PathError ? "PathError" : e instanceof Error ? e.name : typeof e;
    return `THREW ${kind}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const guardRoot = realpathSync(mkdtempSync(join(tmpdir(), "xcode-ro-selfcheck-")));
try {
  // testapp-style fixture
  const testAppDir = join(guardRoot, "repo", "testapp-ios-app");
  mkdirSync(join(testAppDir, "TestApp.xcodeproj"), { recursive: true });
  mkdirSync(join(testAppDir, "TestApp", "Sound ID"), { recursive: true });
  writeFileSync(join(testAppDir, "TestApp", "Sound ID", "SoundLibraryView.swift"), "// fixture\n");
  mkdirSync(join(testAppDir, "TestApp", "TestApp", "AlertToast"), { recursive: true });
  writeFileSync(join(testAppDir, "TestApp", "TestApp", "AlertToast", "x.swift"), "// deps\n");
  // nested excluded project (blockedDirs pin)
  mkdirSync(join(testAppDir, "Excluded", "Excluded.xcodeproj"), { recursive: true });
  writeFileSync(join(testAppDir, "Excluded", "secret.swift"), "// secret\n");
  // Hollins-style fixture
  const hollinsDir = join(guardRoot, "repo", "HollinsWeb2", "Hollins Orders");
  mkdirSync(join(hollinsDir, "Hollins Orders.xcodeproj"), { recursive: true });
  mkdirSync(join(hollinsDir, "Network", "Authenticate"), { recursive: true });
  writeFileSync(join(hollinsDir, "Network", "Authenticate", "TokenStore.swift"), "// fixture\n");

  const testAppWorkspace = join(testAppDir, "TestApp.xcodeproj");
  const hollinsWorkspace = join(hollinsDir, "Hollins Orders.xcodeproj");

  // structureNameFromWorkspace pins (Xcode's structure name ≠ display name).
  check(
    "structureNameFromWorkspace: .xcodeproj basename (testapp)",
    structureNameFromWorkspace(testAppWorkspace) === "TestApp",
    `got "${structureNameFromWorkspace(testAppWorkspace)}"`,
  );
  check(
    "structureNameFromWorkspace: .xcodeproj basename (hollins, spaced)",
    structureNameFromWorkspace(hollinsWorkspace) === "Hollins Orders",
    `got "${structureNameFromWorkspace(hollinsWorkspace)}"`,
  );
  check(
    "structureNameFromWorkspace: .xcworkspace basename",
    structureNameFromWorkspace(join(guardRoot, "Repo", "App.xcworkspace")) === "App",
    `got "${structureNameFromWorkspace(join(guardRoot, "Repo", "App.xcworkspace"))}"`,
  );

  // Production wiring: dirs + parallel structureNames, derived from fake
  // workspace paths exactly as runner.ts does (testapp first = inventory order).
  const dirs = projectDirsFromWindows([
    { workspacePath: testAppWorkspace },
    { workspacePath: hollinsWorkspace },
  ]);
  const structureNames = [
    structureNameFromWorkspace(testAppWorkspace),
    structureNameFromWorkspace(hollinsWorkspace),
  ];
  check(
    "fixture: dirs = [testAppDir, hollinsDir] (canonical, inventory order)",
    dirs.length === 2 && dirs[0] === testAppDir && dirs[1] === hollinsDir,
    `got [${dirs.join(", ")}]`,
  );
  check(
    "fixture: structureNames parallel to dirs",
    deepEqual(structureNames, ["TestApp", "Hollins Orders"]),
    `got [${structureNames.join(", ")}]`,
  );

  const soundLib = join(testAppDir, "TestApp", "Sound ID", "SoundLibraryView.swift");
  const tokenStore = join(hollinsDir, "Network", "Authenticate", "TokenStore.swift");

  // THE F1 FIX: the structure path grep/glob RETURN for the testapp file
  // (project name 'TestApp' ≠ containing dir 'testapp-ios-app') now resolves.
  const f1 = tryScoped("TestApp/TestApp/Sound ID/SoundLibraryView.swift", dirs, [], structureNames);
  check("F1: testapp structure path resolves verbatim", f1 === soundLib, `got "${f1}"`);
  // Backward compatibility: WITHOUT the parameter the pre-fix behavior holds
  // (the doubled firstInside fallback) — the parameter is purely additive.
  const f1NoNames = tryScoped("TestApp/TestApp/Sound ID/SoundLibraryView.swift", dirs, [], []);
  check(
    "F1 backward-compat: no structureNames -> pre-fix doubled fallback",
    f1NoNames === join(testAppDir, "TestApp", "TestApp", "Sound ID", "SoundLibraryView.swift"),
    `got "${f1NoNames}"`,
  );
  // Unchanged readings (existing bases win before the strip candidates):
  const testAppRel = tryScoped("TestApp/Sound ID/SoundLibraryView.swift", dirs, [], structureNames);
  check("testapp project-dir-relative reading unchanged", testAppRel === soundLib, `got "${testAppRel}"`);
  const hollinsStruct = tryScoped(
    "Hollins Orders/Network/Authenticate/TokenStore.swift",
    dirs,
    [],
    structureNames,
  );
  check(
    "Hollins structure path unchanged (parent base wins, pre-strip)",
    hollinsStruct === tokenStore,
    `got "${hollinsStruct}"`,
  );
  // A2's documented accepted ambiguity (SYNTHETIC fixture — the nested deps
  // dir does NOT exist in the real tree): 'TestApp/TestApp' has BOTH readings
  // on disk here (the nested deps dir via base 1, the source subfolder via
  // strip) — A2 lets the existing bases win the tie-break. If this is ever
  // flipped to A1, this check FAILS and must be re-pinned deliberately.
  const dup = tryScoped("TestApp/TestApp", dirs, [], structureNames);
  check(
    "A2 ambiguity pin: 'TestApp/TestApp' -> existing-base reading (nested deps dir)",
    dup === join(testAppDir, "TestApp", "TestApp"),
    `got "${dup}"`,
  );
  // Structure path of a DIRECTORY (the ls result's `path` field form) works
  // too — existsSync accepts directories.
  const dirForm = tryScoped("TestApp/TestApp/Sound ID", dirs, [], structureNames);
  check(
    "structure path for a directory resolves (ls `path` field form)",
    dirForm === join(testAppDir, "TestApp", "Sound ID"),
    `got "${dirForm}"`,
  );
  // A NON-EXISTING structure path does NOT adopt the strip candidate as the
  // fallback — the historical firstInside (first in-project base candidate)
  // stands, so missing files still produce the familiar Xcode error.
  const missing = tryScoped("TestApp/TestApp/Nonexistent.swift", dirs, [], structureNames);
  check(
    "nonexistent structure path -> historical firstInside (strip not adopted)",
    missing === join(testAppDir, "TestApp", "TestApp", "Nonexistent.swift"),
    `got "${missing}"`,
  );
  // Security pins — the strip candidates inherit every existing defense:
  const traversal = tryScoped("../../etc/passwd", dirs, [], structureNames);
  check(
    "traversal refused with structureNames present",
    traversal.startsWith("THREW PathError:") &&
      traversal.includes("resolves outside any open Xcode project"),
    `got "${traversal}"`,
  );
  const absInside = tryScoped(soundLib, dirs, [], structureNames);
  check("absolute path inside -> canonical path returned", absInside === soundLib, `got "${absInside}"`);
  const absOutside = tryScoped(join(guardRoot, "outside.txt"), dirs, [], structureNames);
  check("absolute path outside -> PathError", absOutside.startsWith("THREW PathError:"), `got "${absOutside}"`);
  // blockedDirs honored by the strip candidates: the structure-path reading
  // of a file inside a NESTED EXCLUDED project must never be returned, even
  // though it exists and the prefix matches — the historical firstInside
  // (doubled, nonexistent) fallback stands instead.
  const blockedDir = canonicalProjectDir(join(testAppDir, "Excluded", "Excluded.xcodeproj"));
  const blockedReal = join(testAppDir, "Excluded", "secret.swift");
  const blocked = tryScoped("TestApp/Excluded/secret.swift", dirs, [blockedDir], structureNames);
  check(
    "blockedDirs: structure-path candidate inside a blocked dir is skipped",
    blocked !== blockedReal && blocked === join(testAppDir, "TestApp", "Excluded", "secret.swift"),
    `got "${blocked}"`,
  );
} finally {
  rmSync(guardRoot, { recursive: true, force: true });
}

// ── Summary ────────────────────────────────────────────────────────────────

console.log(`\n${"=".repeat(64)}`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("SELF-CHECK FAILED");
  process.exit(1);
} else {
  console.log("SELF-CHECK PASSED — structural invariants intact.");
  console.log("(This does not replace the TESTING.md live suite; run that separately.)");
  process.exit(0);
}