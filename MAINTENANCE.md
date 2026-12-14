# MAINTENANCE.md — xcode-readonly

**Purpose of this document:** a maintenance handoff for the `xcode-readonly` LM Studio plugin — what the code does, why it's shaped the way it is, and the disciplines any change must follow. It distills the project's development history (chats A–P, archived in `Archive.zip` at the repository root) down to what a maintainer needs. The full development record remains in the handoff/addendum files listed in §11; read those only when you need the backstory behind a specific decision.

**Companion document:** `TESTING.md` (same directory) is the verification reference — regression suites, pinned baselines, and build-state checks. Read it before changing anything observable and after any change.

**Current state (as of the chat-P addendum):** feature-complete and live-verified end-to-end. The §10 punch list (items 1–11) is done; toggle tests are done. What remains: publishing (gated on user direction), two small optional residuals (§9.1), and a set of deliberately-untestable branches (§9.2).

---

## 1. What this is

An **LM Studio plugin** (in-process TypeScript on `@lmstudio/sdk`) that gives local models **read-only, toggle-gated access to Xcode's built-in MCP bridge** (`/usr/bin/xcrun mcpbridge`, Xcode 26.3+) for code archaeology and Apple-docs review. The settings sidebar exposes per-chat toggles so the user controls which Xcode features the model can see.

**Why a plugin (not an external MCP shim):** no installable third-party solution exists (the known proxies are unfiltered stdio pipes), and LM Studio's plugin system provides a native sidebar config UI plus in-process Node that can spawn `xcrun mcpbridge` directly. Accepted trade-off: LM Studio-only (won't work in Goose/Claude Code).

**The structural safety guarantee:** write/execute tools (`XcodeWrite`, `XcodeUpdate`, `XcodeMakeDir`, `XcodeRM`, `XcodeMV`, `ExecuteSnippet`, `BuildProject`, `RunAllTests`, `RunSomeTests`) are **never mapped at all** — they cannot be seen or called. This is structural, not prompt-level. Gated tools for disabled features are likewise never registered (enforcement by omission).

**Data flow:**

```
LM Studio chat
   │  in-process plugin API (@lmstudio/sdk)
   ▼
xcode-readonly plugin        ← settings sidebar: per-chat toggles + project filters
   │  open-projects boundary · path scoping · result truncation
   │  source labeling · tabIdentifier auto-injection
   │  argument mapping resolved against the live upstream schema
   ▼  MCP over stdio (one persistent session, lazy-spawned)
/usr/bin/xcrun mcpbridge
   ▼
Xcode (project must be open; "Allow external agents to use Xcode tools" enabled)
```

---

## 2. Quick start for maintainers

### Build & run

```bash
cd xcode-readonly   # your local clone of this repository
npm install          # already done; node_modules/ present
lms dev -i           # build + install into LM Studio; watcher hot-reloads on source edits
```

- `lms dev` regenerates `.lmstudio/entry.ts` (runtime shim — do not edit) and `.lmstudio/dev.js` (the esbuild bundle — generated, do not edit).
- **esbuild does NOT type-check.** A green build does not mean correct code. Several silent runtime breakages shipped "green" during development and were only caught by the audit discipline below.

### The unload rule (critical)

**Every source edit unloads the plugin instance bound to the current chat** → all tool calls in that chat return "Plugin unloaded." **A fresh chat is required after every source edit before any live test.** This is why development was batched into "edit batches" each verified in the next fresh chat.

Settings-side changes are different: the tools provider rebuilds *between generations within the same chat*, so sidebar toggle/filter changes apply on the next generation with no fresh chat. **But** the model-visible tool schema is frozen at a chat's first generation — a newly *enabled* gated tool is only usable in a fresh chat (a disabled one stops resolving immediately; the provider is live in both directions, the schema is not). Also: per-chat config is inherited/persisted across chats — set toggles explicitly in each fresh chat; never rely on defaults.

### Edit discipline (hard-won; follow it on every change)

Full-file writes have repeatedly introduced silent semantic slips that esbuild compiled green. The mandatory discipline:

1. **Batch related edits** — every edit unloads the current chat, so make all intended changes at once.
2. **Read back and DIFF against the pre-write backup.** Backups are auto-captured under `.lmstudio-fs-backup/` at the workspace root (currently `~/Development/AI/plugins/.lmstudio-fs-backup/xcode-readonly/`) on every write. Diff the re-read file against the backup: every unchanged section must be byte-identical; only the intended regions may differ. (A `withTimeout` slip in an *unchanged* section was only caught this way.)
3. **Grep the rebuilt bundle** (`.lmstudio/dev.js`) for: (a) new markers PRESENT, (b) known-bad fragments ABSENT, (c) legacy invariants INTACT. Note esbuild renames locals (e.g. `text` → `text2`) — grep for the renamed form. The full marker lists are in TESTING.md §6.
4. **Verify WHICH VARIABLE a condition reads**, not just line presence. A chat-M defect was an unsatisfiable guard condition (`windows.length > 0 && projectDirs.length === 0` — both derived from the same filtered list) that line-presence checks passed but live verification caught as dead code.
5. Pin any new observable wording/behavior as a baseline in TESTING.md §4 (and record what it superseded).

### The `withTimeout` trap

`src/bridge.ts` `withTimeout` must keep its ORIGINAL form: `let timer` declared outside the executor + `Promise.race([promise, timeout]).finally(() => clearTimeout(timer))`. A rewrite once moved the cleanup inside the executor as `timeout.finally(...)` — a TDZ ReferenceError on every `doCall` that esbuild compiled green. If you touch bridge.ts, diff this function against the backup specifically.

### Packaging & dual entry (Phase 4)

- `npm run build` (tsc) emits `dist/`. `npm pack` (via the `prepack` hook) ships `dist/` + `manifest.json` + docs only — the `files` whitelist is load-bearing because `dist/` is gitignored (without it, the tarball would contain no code).
- **Entry resolution:** `lms dev`/`lms push` use the generated `.lmstudio/entry.ts` shim → `src/index.ts`. The `main` field is NOT consulted by `lms` (verified against the generated shim — it has always imported `src/index.ts`, even back when `main` pointed at a nonexistent `index.js`). `bin` (`xcode-readonly` → `dist/mcp/bin.js`; tsc preserves the shebang — verified against the installed compiler) is the stand-alone stdio MCP server entry. `src/mcp/server.ts`'s `require.main === module` guard means importing it never auto-starts the server; the bin wrapper calls `main()` explicitly.
- `@lmstudio/sdk` lives in **devDependencies**: npx consumers only get `dependencies` (@modelcontextprotocol/sdk + zod — everything the MCP path imports). The plugin path still resolves the SDK locally because npm installs devDependencies by default. After ANY package.json change: `npm install` (regenerate `package-lock.json` — LM Studio relies on it), the standing gates (`npx tsc --noEmit`, both self-checks), then `lms dev` reload + fresh chat. The Hub-install path (what `lms push` consumers receive) is the open verification item — handoff §6, Phase 4.

### Live-test prerequisites

- Xcode running with the test project(s) open; **Settings → Intelligence → Model Context Protocol → "Allow external agents to use Xcode tools"** enabled.
- Test projects used throughout development: **Hollins Orders** (`/Users/woody/Development/hollins/HollinsWeb2/HollinsOrdersSwiftUI/Hollins Orders`) and **LightBox** (`/Users/woody/Development/Lightbox/LightBox`); **testapp-ios-app** (`/Users/woody/Development/testapp/testapp-ios-app`) — the layout where Xcode's project name (`TestApp`, from `TestApp.xcodeproj`) ≠ the containing dir's basename (`testapp-ios-app`); the defect-F1 fixture (structure-path round-trip, §7 fact 3). `/Users/woody/Development/AI/plugins/unallowed` served as an out-of-boundary probe directory.
- Tab ids (`windowtab-…`) are **session-specific** — they change when Xcode restarts. Never pin them; pin shapes/wordings.

---

## 3. Architecture — file map

```
xcode-readonly/
  manifest.json      # {"type":"plugin","runner":"node","owner":"w3woody","name":"xcode-readonly","revision":1}
  package.json       # dual entry: main dist/index.js (LM Studio) · bin dist/mcp/bin.js (stdio MCP server).
                     # dependencies: @modelcontextprotocol/sdk ^1.0.0 · zod 4.6.7 (pinned; moved off 3.25.76 for GHSA-mrhx-c7xc-m3w5, 2026-12-14 — see §9.5) — everything the MCP path imports.
                     # devDependencies: @lmstudio/sdk ^1.5.0 (plugin path only) · @types/node · typescript
  tsconfig.json      # strict, module: NodeNext (preserves dynamic import() natively — do not change)
  README.md          # user-facing docs (config/tool tables, boundary model, troubleshooting, MCP server section)
  MAINTENANCE.md     # this file — what the code does and why
  TESTING.md         # how to verify it — regression suites + pinned baselines + build-state checks
  src/
    index.ts         # main(context) → withConfigSchematics + withToolsProvider (10 lines)
    config.ts        # per-chat config schema (sidebar fields)
    toolMap.ts       # ARG_ALIASES + resolveArg() + SEND_ABSOLUTE_PATHS
    bridge.ts        # persistent MCP client + window routing + tabIdentifier handling  ← the critical file
    pathGuard.ts     # path scoping against the open-projects boundary
    truncate.ts      # head-truncation with explicit markers
    fanOut.ts        # path-less multi-project search with per-project summaries
    core/            # client-agnostic core (Phase 1): types.ts · util.ts · toolSpecs.ts (the curated tool table) · runner.ts (the run() pipeline)
    toolsProvider.ts # thin LM Studio adapter: config → core runner → SDK rawFunctionTool() objects (zod 4 → JSON Schema; see §9.5)
    mcp/             # stand-alone stdio MCP server (Phases 3–4): server.ts · configEnv.ts · bin.ts (the bin entry)
  .lmstudio/         # GENERATED by lms dev: entry.ts (shim) + dev.js (bundle). Never edit.
  node_modules/
```

**Environment variables** (not sidebar): `XCODE_BRIDGE_XCRUN` (default `/usr/bin/xcrun`), `XCODE_BRIDGE_TIMEOUT_MS` (default 45000). The stand-alone MCP server additionally reads the `XCODE_RO_*` variables (README env-var table; parsed by `src/mcp/configEnv.ts`).

### Per-file responsibility

| File | Does | Why it's shaped this way |
|---|---|---|
| `config.ts` | Declares the sidebar schema: `maxReadLines` (400), `maxResultChars` (12000), `excludedProjects`/`allowedProjects` (string arrays, default empty), and 5 booleans (`enableBuildLog`, `enableTestList`, `enableNavigatorIssues`, `enableRenderPreview`, `showWindowTool`). | Per-chat config (LM Studio pattern). The old `allowedProjectRoots` field was **removed** by the boundary pivot (§4) — do not re-add it. Field shapes mirror the zexigh/filesystem plugin, which is known to build against this SDK version. |
| `toolMap.ts` | Maps model-facing arg names → upstream parameter names via alias candidates (`ARG_ALIASES` + `resolveArg`); holds `SEND_ABSOLUTE_PATHS = true`. | Apple may rename parameters between Xcode point releases (schema drift). Resolution happens at call time against the LIVE cached schema, and drift fails loudly with an error listing what the installed Xcode actually accepts. `SEND_ABSOLUTE_PATHS = true` is the deliberate addressing scheme (§7 fact 3); the `false` branch (`toProjectRelative`) is the documented escape hatch. |
| `bridge.ts` | The persistent MCP client: lazy single-flight connect, `tools/list` cache, `mapArgs()` (alias resolution + strict routing gate + tab injection), `callBridge()`, window inventory (`listWindows` — always fresh), window parsing/sanitization (`extractWindows`/`findWindows`/sanitizers), the matcher (`pathMatches`/`workspaceCandidates`/`normalizeForMatch`/`pickWindowFor`), annotation-only `routeCall()`, the tab-required recovery ladder, `friendlyError()`. | See §5 and §8. This file carries the most accumulated hard-won fixes; treat edits here with the full audit discipline. |
| `pathGuard.ts` | Path scoping: `canonicalProjectDir()` (the dedupe key), `canonicalProjectFilterEntry()`, `structureNameFromWorkspace()`, `projectDirsFromWindows()`, `assertScopedPath(input, dirs, blockedDirs, structureNames)`, `toProjectRelative()`, `PathError`. | The boundary is the open projects (§4), not config. Realpath canonicalization + prefix check refuses `..` traversal and symlink escapes. Relative inputs resolve against each project dir THEN each dir's parent (prefer the candidate that exists on disk) — see §7 fact 3 for why — THEN (defect F1 fix, option A2) via the structure-name candidates: for inputs starting with `<structureName>/` (Xcode's project name = the workspace file's basename minus `.xcodeproj`/`.xcworkspace`, e.g. `TestApp`), strip the prefix and resolve the remainder against the project dir. That is Xcode's structure-path grammar; the parent base reconstructs it ONLY when the structure name equals the containing dir's basename. The candidates run AFTER the existing bases (zero behavior change where a base resolves) and BEFORE the not-yet-existing fallback, under the same inside/blocked/exists checks — no scope widening. |
| `truncate.ts` | Head-truncation: line cap (reads) + char cap (all), with explicit markers naming the setting to raise. | Context is the scarce resource for small local models. Head-biased because the beginning of a file / first matches usually matter most. |
| `fanOut.ts` | `runFanOut()`: one upstream call per unique effective project, summarized into a compact per-project map (`FILE_LIST_CAP=10`, `LS_ENTRY_CAP=40`, `FRAGMENT_ERROR_CAP=200`). | Path-less multi-project search: a small local model would otherwise answer from partial data ignoring an "also open" note (§7 fact 8). Reuses `mapArgs`/`callBridge` unchanged — bridge.ts is not touched by fan-out. |
| `core/` + `toolsProvider.ts` | The client-agnostic core (`toolSpecs.ts` = the curated table; `runner.ts` = the `run()` pipeline + annotations + the boundary report) and the thin LM Studio adapter. | Phase 1 extraction: both frontends consume the SAME table and engine, so the read-only guarantee is never forked. Enforcement by omission lives in `selectTools`/`TOOL_SPECS`; the adapter only wires config and the SDK `rawFunctionTool()` objects (§9.5). `runner.ts` derives `structureNames` parallel to `projectDirs` (first window per dedupe key) and passes them to `assertScopedPath` (defect F1 wiring). |
| `mcp/` | The stand-alone stdio MCP server: `server.ts` (buildServer + main, dynamic SDK import, `require.main` guard), `configEnv.ts` (pure env → ResolvedConfig adapter), `bin.ts` (the executable entry). | Phases 3–4: the Goose-facing twin of `toolsProvider.ts`. Same curated table, same runner; errors are ordinary text (no MCP `isError`) and truncation wording is LM Studio's verbatim — settled parity decisions (handoff §1). |

---

## 4. The access boundary model (the core concept)

**"Open = accessible."** The set of Xcode projects currently open in Xcode windows defines what the model can reach. There is no roots/path allowlist configuration — the boundary is visible and user-controllable (the windows are on screen; changing it is one click), and it cannot drift stale the way config can.

This replaced an earlier `allowedProjectRoots` config, which was found to be input-side only: with multiple windows open, Xcode silently routed calls to the frontmost window and results from non-allowed projects flowed through unfiltered. The pivot makes the boundary match what the platform actually provides (Xcode's own MCP setting is a global on/off, not per-path).

### The effective boundary

```
effective boundary = open ∩ allowedProjects − excludedProjects
```

- Keyed by **`canonicalProjectDir(workspacePath)`** = realpath-canonicalized `dirname(workspacePath)` — the shared dedupe key for the guard, filters, report, and fan-out.
- **Duplicate windows:** the same project open in several Xcode windows is ONE accessible project (DEDUPE, not error). Xcode legitimately allows this, a read-only plugin can't close windows, and both windows serve identical data. The report groups duplicates with a `(open in N Xcode windows)` suffix; the path-less announcement counts unique projects. (Note: the Xcode version used in testing enforced one window per project, so this branch is code-level-verified only.)
- **`excludedProjects` (item 9) is INVISIBLE by design:** an excluded project drops out of the report, the guard's reference set, the path-less default, routing, and the announcement — its name NEVER appears in a refusal (that would leak it to the model; the sensitive-project-left-open case is the point of the feature).
- **`allowedProjects` (item 10) is an optional narrowing:** empty (default) = every open project accessible, byte-for-byte the pivot behavior; non-empty narrows within the open set.
- Both filter lists accept a project directory path OR its `.xcodeproj`/`.xcworkspace` path (both normalize to the same key). A mis-typed entry silently filters nothing — `xcode_projects` (which reports the effective boundary) is the verification.
- **Filtered-empty:** projects ARE open but filters removed them all → every call that needs the boundary (including path-less tools — otherwise Xcode would answer from a filtered-out window) refuses with `noAccessibleProjectsError`. This check must test the RAW inventory (chat-M fix, §8).
- **Nested-project blocklist:** `assertScopedPath` takes `blockedDirs` (open-but-filtered-out dirs). A candidate inside a blocked dir is refused even when it also lies inside an effective dir — otherwise an excluded `.xcodeproj` nested inside an accessible project folder would pass the prefix check and route to the deeper (excluded) workspace. Untestable without a nested-project fixture (code-level guarantee only; headless pins for the strip candidates' blocked-check live in `test/selfcheck.ts`).

---

## 5. Request pipeline

### 5.1 `bridge.ts` — connection & argument mapping

- **Lazy, persistent MCP session.** `ensureBridge()` single-flight-spawns `xcrun mcpbridge`, connects, and caches `tools/list` into `toolCache`. One session is reused across calls (respawn-per-request proxies are slower). The MCP SDK is loaded via dynamic `import()` so it works with ESM-only and dual builds — this is why `tsconfig.json` uses `module: NodeNext` (downleveling `import()` to `require()` would break it).
- **`mapArgs(upstream, args, routing)`** resolves each model-facing argument against the LIVE cached schema (`resolveArg`), then enforces routing:
  - **Strict gate (task 2):** if `routing.explicitPath` is set (the model supplied a path), the window inventory is listed FRESH and `pickWindowFor` must match — no match → the call is refused HERE with `unresolvedRoutingMessage`, before Xcode ever sees it (never a silent frontmost route). If the schema declares `tabIdentifier`, the resolved tab is injected.
  - Listing failure / empty inventory → the strict check is SKIPPED and lenient behavior applies (a flaky listing must not block otherwise-valid calls — documented escape hatch).
  - **`tabIdentifier` injection:** injected proactively only when the schema declares/mentions it. An UNDECLARED parameter is never force-injected (the bridge may strip or reject it). Xcode's runtime tab demands are caught reactively (§5.3).
  - Required-but-missing upstream args → a self-diagnosing error naming them.
- **`callBridge(name, args, routing)`** calls `doCall` (with `withTimeout`), then: tab-required error → recovery ladder; stale-session/dead-tab error → one reset-and-retry; otherwise rethrow.

### 5.2 `core/runner.ts` — `run(spec, args, ctx)` (extracted from toolsProvider.ts in Phase 1)

The shared execution path for every tool:

1. **Conditional inventory fetch.** If the call needs the boundary (has `pathArgs`, or `defaultPathToRoot`, or `labelSource`), fetch windows FRESH (`listWindows`). `documentation_search` (local) and `xcode_list_windows` (the listing itself) skip this — the bridge stays lazy for them.
2. **Keep `rawWindows`**, then apply session filters (`applyProjectFilters`) → effective windows. `projectDirs = projectDirsFromWindows(effective)`. Alongside it, derive **`structureNames`** — Xcode's project-structure name per project (`structureNameFromWorkspace`, first window per dedupe key, parallel to `projectDirs`) — the defect-F1 wiring (§7 fact 3).
3. **Filters active:** compute `blockedDirs` from `rawWindows`; if `rawWindows.length > 0 && windows.length === 0` → throw `noAccessibleProjectsError` (the chat-M fix — this must read the RAW list; see §8).
4. **Fan-out check:** `spec.fanOut && !modelSuppliedPath && projectDirs.length >= 2` → `runFanOut(...)` and return. (`modelSuppliedPath` is judged on the ORIGINAL args.)
5. **Scope path args:** each supplied path → `assertScopedPath(v, projectDirs, blockedDirs, structureNames)` → rewritten to absolute (`SEND_ABSOLUTE_PATHS`) or project-relative. Omitted path + `defaultPathToRoot` → default to `projectDirs[0]` (first EFFECTIVE project; needed because upstream `XcodeLS` requires `path`).
6. **Routing:** `explicitPath` = the scoped path of the first model-supplied path arg (explicitness judged on ORIGINAL args, not the defaulted `safe` copy); `fallbackPath = projectDirs[0]`.
7. **`mapArgs` → `callBridge`** as §5.1.
8. **Truncate** (`truncateResult`), then **annotate** if `labelSource`: `routeCall(routing)` (a separate fresh listing, annotation-only, never throws) → `annotateRoute` → prepend the label/note lines. Annotation is ADDITIVE and never gates anything; it can only under-claim (UNKNOWN), never mis-claim. Xcode errors are NOT labeled.
9. **Errors:** `PathError` messages pass through verbatim; everything else → `friendlyError` (actionable mappings + the two-item checklist suffix).

### 5.3 Window resolution & the recovery ladder (`bridge.ts`)

- **`listWindows()` ALWAYS fetches fresh — there is NO cache** (chat-H fix, defect #4). Xcode's window set changes arbitrarily mid-session (user opens/closes projects); a cached view is stale in one direction or the other, and the strict gate is a security boundary. `XcodeListWindows` is cheap on the persistent local session, so freshness wins. (A cached inventory once false-refused a valid path in a newly opened project — and a closed project lingering in a cache would pass the strict gate with a dead tab id.)
- **`extractWindows(text)`** parses the inventory, pinned to the observed direct shape (§7 fact 1): JSON-parse → `findWindows` (recursive walk for `{tabIdentifier, workspacePath}` records) → if no records but the object carries a non-empty string `message`, the line regex runs against the DECODED message (`lineSource`). Every candidate pair is sanitized (`sanitizeWorkspacePath`/`sanitizeTabIdentifier`); invalid entries are DISCARDED, so a garbage parse degrades to `[]` (= "no inventory", strict check skipped), never to an inventory that blocks valid paths.
- **The matcher** (`pathMatches` → `workspaceCandidates` + `matchesOneWorkspace`, all symlink/case-normalized via `normalizeForMatch`): a hint is tested against TWO workspace candidates — (a) the suffix-stripped workspacePath and (b) the workspace's CONTAINING directory. Candidate (b) exists because the `.xcodeproj` can sit INSIDE the project folder (§7 fact 2); with only (a) the normalized workspace is one segment deeper than the project dir and every explicit file path outside the app-target subdir was falsely refused. Explicit-path matching is STRICT (several matches → deepest normalized workspace wins, deterministically); path-less picking is LENIENT (single window → it; else fallback-hint match; else null).
- **Recovery ladder** (`recoverFromTabRequired`, bounded — at most three further Xcode calls + one session reset): (1) fresh inventory (error echo as fallback parse source) → pick → inject → retry; (2) reset the bridge session → retry WITHOUT injection (tests self-binding); (3) re-resolve under the fresh session → inject → retry. Still refused → `tabDiagnostic` naming every step tried and whether the live schema declares `tabIdentifier` at all (if not, the bridge is likely stripping the injected parameter).
- **`routeCall(routing)`** (tasks 3+4): resolves the addressed window from a fresh inventory using the SAME `pickWindowFor` logic — but annotation-only: never refuses, never reroutes, NEVER throws (a listing failure degrades to `{window: null, windows: [], listed: false}` so annotation can never break a successful call or mis-claim a source).

---

## 6. Tool surface

| Model-facing | Upstream bridge tool | Gate | Notes |
|---|---|---|---|
| `xcode_read` | `XcodeRead` | always | line-capped; labeled |
| `xcode_glob` | `XcodeGlob` | always | fan-out; labeled (no path arg → no path-less note) |
| `xcode_grep` | `XcodeGrep` | always | `defaultPathToRoot`; fan-out; labeled |
| `xcode_ls` | `XcodeLS` | always | `defaultPathToRoot` (upstream requires `path`); fan-out; labeled |
| `documentation_search` | `DocumentationSearch` | always | runs locally — no window; deliberately unlabeled |
| `xcode_projects` | `XcodeListWindows` (plugin-formatted) | always — ungated | the boundary report; plugin-level composite; deliberately unlabeled |
| `get_build_log` | `GetBuildLog` | `enableBuildLog` | labeled; arg-less → `parameters: {}` |
| `get_test_list` | `GetTestList` | `enableTestList` | labeled; arg-less → `parameters: {}` |
| `list_navigator_issues` | `XcodeListNavigatorIssues` | `enableNavigatorIssues` | labeled; arg-less → `parameters: {}` |
| `refresh_file_issues` | `XcodeRefreshCodeIssuesInFile` | `enableNavigatorIssues` | labeled; residual §9.1(b) |
| `render_preview` | `RenderPreview` | `enableRenderPreview` | EXECUTES view code — off by default; labeled |
| `xcode_list_windows` | `XcodeListWindows` | `showWindowTool` | debug; RAW output, deliberately unlabeled so it stays byte-comparable with pinned captures |

**Never mapped (structural read-only guarantee):** `XcodeWrite`, `XcodeUpdate`, `XcodeMakeDir`, `XcodeRM`, `XcodeMV`, `ExecuteSnippet`, `BuildProject`, `RunAllTests`, `RunSomeTests`.

**`tabIdentifier` is never model-visible** — resolved from the window inventory and injected whenever needed.

**Arg-less tools MUST declare `parameters: {}`.** The LM Studio adapter (`toolsProvider.ts`) does `z.object(parameters)` + `safeParse` on every invocation (as the SDK's old `tool()` wrapper did under zod 3), and the MCP SDK builds the same object schema; an omitted field becomes `z.object(undefined)`, which constructs fine and only fails at parse/conversion time, before the implementation runs. The tool still registers (so the crash only surfaces at call time). There are FIVE `parameters: {}` sites: `xcode_projects`, the three arg-less gated tools, and `xcode_list_windows`.

---

## 7. Xcode facts that shaped the code (hard-won observations)

1. **`XcodeListWindows` direct response shape (PINNED).** A single JSON object with one `message` key; its value is the echo line(s) `* tabIdentifier: <id>, workspacePath: <path>` (+ trailing newline), JSON-string-escaped (`\/` for every `/`). Multi-window: one echo line per window, same `message`. Example (shape; tab ids vary per session):
   `{"message":"* tabIdentifier: windowtab-XXXX, workspacePath: \/Users\/woody\/...\/Project.xcodeproj\n"}`
   The error-ECHO shape (plain lines, no escaping) is still handled — the line regex + sanitizer cover it. `xcode_list_windows` is deliberately unannotated so its raw output stays byte-comparable with this capture.
2. **The `.xcodeproj` can sit INSIDE the project folder** (`…/Hollins Orders/Hollins Orders.xcodeproj`), while Xcode's project-structure paths are relative to the folder's PARENT. This is why the matcher tests the containing-directory candidate (§5.3) and why `resolveBases` includes parent dirs.
3. **Xcode's file tools RETURN "project structure" paths but ACCEPT absolute paths** that map into the project (Xcode echoes "use the project structure path…" and serves the content anyway). Hence `SEND_ABSOLUTE_PATHS = true` is the deliberate addressing scheme. **The structure-path grammar (established live 2026-12-13, defect F1):** a structure path = `<project name>/<path relative to the directory CONTAINING the .xcodeproj/.xcworkspace>`, where the project name = the workspace file's basename minus its extension (e.g. `TestApp` for `…/testapp-ios-app/TestApp.xcodeproj`) — NOT necessarily the containing dir's basename, and NOT the plugin's display name (`projectName()` = the containing-dir basename). `SEND_ABSOLUTE_PATHS = true` keeps addressing structural, and result→argument round-trips are structural in BOTH layouts: the guard resolves result paths against project dirs AND their parents, preferring the candidate that exists on disk — which reconstructs a structure path ONLY when the project name equals the containing dir's basename (the "project inside the project folder" layout). When they differ (the testapp-ios-app layout), the project-dir base DOUBLES the name segment and the parent base lands outside the project (defect F1 — grep/glob results could not be read back verbatim). The F1 fix adds the structure-name candidates to `assertScopedPath` (option A2: for inputs starting with `<structureName>/`, strip the prefix and resolve the remainder against the containing dir; tried AFTER the existing bases, BEFORE the not-yet-existing fallback; same inside/blocked/exists checks). Known accepted A2 ambiguity: when BOTH readings of an input exist on disk (a nested dir of the same name as the project), the existing bases win the tie-break. Headless pins in `test/selfcheck.ts`; live pin SR10 in TESTING.md §2.
4. **`tabIdentifier` is enforced at RUNTIME even when the cached schema doesn't list it as required** (Xcode 26.3). Wording varies by version/context ("tabIdentifier is required for this action" / "A valid tabIdentifier is required. Choose from the following open windows: …") — `isTabRequiredError` matches observed phrasings, not one exact string. Xcode's error text enumerates the open windows, which is also a parse source.
5. **With multiple windows open, Xcode may silently route calls to the frontmost window** (wrong-project results). This is what the strict routing gate + labeling exist to prevent.
6. **Tab ids are session-specific** (`windowtab-…` changes when Xcode restarts). Never trust/pin them; the window inventory is always fetched fresh.
7. **`XcodeGrep`'s zero-match result puts the sentinel string `"No matches found"` in `results`** — it is NOT an empty array. This is the cause of the cosmetic fan-out deviation in §9.1(a).
8. **XcodeGrep zero-match / result shapes** (parsed by `fanOut.summarizeResult`): glob `{matches, pattern, searchPath, totalFound, truncated}`; grep `{matchCount, message, pattern, results, searchPath, truncated}`; ls `{items, message, path}`.
9. **The Xcode version used in testing enforced one window per project** (File > Open…, `open`, and symlink spellings all focused the existing window) — the duplicate-window branch is therefore code-level-verified only.
10. **Casing quirks are absorbed** by realpath canonicalization (e.g. parent `Lightbox` vs project folder `LightBox` on a case-insensitive volume).
11. **`XcodeRefreshCodeIssuesInFile` rejected a valid absolute path that `XcodeRead` accepts** (see §9.1(b)) — a tool-specific path-handling difference, not a plugin bug.
12. **`xcode_ls` entries are names RELATIVE TO THE LISTED DIRECTORY** (verified live in both layouts, session 4) — NOT structure paths, and they do NOT round-trip verbatim (a bare entry misroutes via the guard's not-yet-existing fallback; TESTING.md §2 SR4 note / defect F2). The ls result's `path` field + Xcode's message DO hand the model the listed directory's structure path — that is the round-trippable form.

---

## 8. Design invariants (do not regress)

1. **Enforcement by omission.** Gated tools never enter the returned array; write/execute tools are never mapped at all.
2. **`tabIdentifier` is never model-visible**, and an UNDECLARED parameter is never force-injected (the bridge may strip/reject it). Reactive recovery covers undeclared runtime enforcement.
3. **The window inventory is ALWAYS fresh — no cache** (§5.3). Never reintroduce a window cache, even with a TTL: any cached view is stale in one direction or the other, and the strict gate is a security boundary.
4. **A garbage parse degrades to `[]`** (strict check skipped), never to an inventory that blocks valid paths. Sanitize every parsed window entry; discard invalid ones.
5. **The labeling invariant:** no call may silently hit a window the caller didn't intend — every labeled response states its source project. Labels under-claim only (UNKNOWN, never a wrong claim). Deliberate exclusions from labeling: `documentation_search`, `xcode_list_windows`, `xcode_projects`, and ALL Xcode errors (their verified wording is byte-compared across sessions).
6. **Exclusion is invisible.** An excluded/filtered-out project is never named in any refusal, report, or announcement.
7. **Empty filters = the pivot behavior, byte-for-byte.** The filters narrow the boundary; they never replace "open = accessible".
8. **Duplicate windows = ONE project** (dedupe by `canonicalProjectDir`, not error).
9. **`SEND_ABSOLUTE_PATHS = true` is the deliberate addressing scheme** (not a guess). The `false`/`toProjectRelative` branch is the documented escape hatch if a future Xcode rejects absolute paths.
10. **Annotation is additive and never gates.** `routeCall` never throws, never refuses, never reroutes; the security-relevant strict gate stays in `mapArgs`.
11. **Fan-out iterates the EFFECTIVE boundary** (filtered inventory) and dedupes per unique project; one project's failure is reported inline and never sinks the fan-out.
12. **The filtered-empty refusal and `blockedDirs` must test the RAW inventory** (chat-M fix). If you touch `run()`, verify these read `rawWindows`, not the filtered list.
13. **The guard's refusal behavior/wording is keep-as-is.** It passed every live run; the pivot changed only its reference set (roots → open projects) and the boundary noun.
14. **The structure-name strip candidates never widen the boundary** (defect F1 fix). They are prefix-checked against every canonical project dir, blocked-checked, and existence-checked exactly like every other candidate; stripping only removes the project-name segment, so a candidate stays strictly inside the project dir. They run AFTER the existing bases and BEFORE the firstInside fallback (option A2 — zero behavior change where an existing base resolves), and a nonexistent strip candidate is NOT adopted as the fallback. If you touch `assertScopedPath`, re-run the `test/selfcheck.ts` pathGuard section — it pins both the fix and these invariants (including the A2 ambiguity tie-break).

---

## 9. Open items & known residuals

### 9.1 Optional residuals (batch for a future edit batch; each needs explicit user confirmation)

- **(a) Zero-match grep sentinel in fan-out.** `fanOut.summarizeResult`'s count-0 branch fires only when the file list is empty, but `XcodeGrep`'s zero-match result puts `"No matches found"` in `results` (§7 fact 7), so the segment reads `* <Name> — 0 matches: No matches found`. Cosmetic, bounded, no leak. One-line fix candidate: filter the sentinel from `files`, or treat `matchCount === 0` as an empty file list. **NOT applied.**
- **(b) `refresh_file_issues` path-handling anomaly.** On a path `xcode_read` accepts, `XcodeRefreshCodeIssuesInFile` returned an Xcode-side "File not found in project structure" for the correct resolved absolute path. The plugin's resolution is right; this tool apparently rejects absolute paths that `XcodeRead` tolerates (may expect a project-structure-relative path). Candidate fix: route path-bearing gated tools that reject absolute paths through a project-structure-relative form, or capture `XcodeRefreshCodeIssuesInFile`'s live schema to confirm the expectation. **Recorded, not fixed.** (Note: the defect-F1 fix does NOT change what is sent upstream — still absolute paths under `SEND_ABSOLUTE_PATHS = true` — so this residual is unaffected.)

### 9.2 Deliberately-untestable branches (documented, NOT failures)

These need environments the test setup can't produce; they are code-level-verified only (also listed in TESTING.md §5). Do not "fix" them as if they were bugs:

- Both `noBoundaryError` wordings (need ZERO open Xcode windows).
- `mapArgs`' task-2 refusal as the FIRST observable (needs a mid-call window-set change between the guard's listing and the gate's listing — a rare race; the guard normally fires first with the boundary wording).
- `SEND_ABSOLUTE_PATHS = false` branch (the flag stays true).
- The item-11 duplicate-window branch (the tested Xcode enforces one window per project).
- The nested-project `blockedDirs` refusal — needs a nested-project fixture.
- The fan-out per-project "search failed" inline branch — no project failed in testing.
- The "several windows are open" / "default root matched no open window" note variants — need distinct projects sharing a display name / an unmatched default root.

### 9.3 Publishing (gated on explicit user direction — NOT started)

`manifest.json` `owner` is already set (`w3woody`). Publishing is: `lms push` → the Hub page gets the "Run in LM Studio" deeplink.

### 9.4 Deferred design ideas (post-v1, user decisions required)

Labeled fan-out refinements are DONE (item 8). Remaining ideas from the punch list, all optional: global config schematic for the xcrun path; mid/tail-biased truncation; an audit log (zexigh `auditLog.ts` pattern).

---

### 9.5 zod 4 and the LM Studio SDK (2026-12-14)

- `zod` moved 3.25.76 → **4.6.7** to clear **GHSA-mrhx-c7xc-m3w5** (array-validation memory exhaustion, fixed in 4.6.6). Our own schemas use no arrays, so real exposure was low; the driver is a clean prod `npm audit`.
- `@modelcontextprotocol/sdk` 1.32.2 accepts zod `^3.25 || ^4.0` natively — `src/mcp/*` unchanged. Visible differences: `tools/list` no longer carries `additionalProperties: false` (runtime identical — both zods strip unknown keys), and validation messages use zod 4 wording.
- **`@lmstudio/sdk` (1.5.0, and still 2.1.0) depends on zod ^3.** Its `tool()` wraps `parameters` in its OWN zod 3 `z.object` and `zod-to-json-schema`: with zod 4 schemas the model sees `properties: {}` and every call throws `keyValidator._parse is not a function`. The headless gates never load `@lmstudio/sdk`, so they cannot catch this.
- Fix: `toolsProvider.ts` registers `rawFunctionTool` (marked `@experimental` in the SDK) with `z.toJSONSchema(z.object(params), {target: "draft-7"})` — verified identical to the old zod-to-json-schema output for all tools — and validates args with zod 4 itself. If LM Studio's SDK moves to zod 4, `tool()` could return.
- Residual: plain `npm audit` still flags the zod 3 nested under `@lmstudio/sdk` (devDependency; only LM Studio can fix). `npm audit --omit=dev` is clean.
- Live check owed: `lms dev` + one tool call in LM Studio (the rawFunction path was verified headlessly only).

## 10. Verification & baselines

**The canonical home for test procedures and pinned baselines is `TESTING.md`** (same directory). It holds the Standing Regression Suite (§2), the per-feature suites (§3), the byte-exact pinned wordings and known payloads (§4), the deliberately-untestable branches (§5), and the build-state grep markers (§6). Read it before changing anything observable, and after any change.

The discipline: observable wordings are compared byte-for-byte across sessions, so a change to any pinned string — source labels, path-less/fan-out notes, refusal/error templates, truncation markers, the raw `XcodeListWindows` shape, etc. — is a behavior change. Update the corresponding entry in TESTING.md §4 and record what it superseded. The full historical transcript of each baseline lives in the addendum chain (§11).

---

## 11. History documents map

The development history (the addendum chain below + the chat transcripts) is archived in `Archive.zip` at the repository root — the files listed below are no longer in the working tree. **The addendum chain is a "supersedes" sequence — the latest addendum is the canonical state; earlier ones are the implementation/history record.** Read this section only for the backstory. The reusable parts of this history — the verification suites and pinned baselines — have been extracted into `TESTING.md` (same directory); treat the chain below as the historical record and TESTING.md as the forward-looking testing reference.

| File | Role |
|---|---|
| `xcode-readonly-handoff.md` | The main handoff (chats A–G): original architecture, §4 live baselines, §5 fix batches, §6 open items, §8 design decisions, §10 pivot + punch list. The design-rationale record. |
| `xcode-readonly-handoff-chat-H-addendum.md` | Chat H (task-2 re-verified) + chat I (task-13 regression, tasks 3+4). Defect #4 (stale window cache) + the cache-removal fix. |
| `xcode-readonly-handoff-chat-J-addendum.md` | Chat J: tasks 3+4 verified; the §10 tasks 5+6+7 pivot batch (roots removed, guard repurposed, `xcode_projects` added). |
| `xcode-readonly-handoff-chat-K-addendum.md` | Chat K: pivot verified 10/10 (pivot COMPLETE); item-11 duplicate-window policy implemented. |
| `xcode-readonly-handoff-chat-L-addendum.md` | Chat L: item-11 regression verified (duplicate branch untestable); items 9+10 (session filters) implemented. |
| `xcode-readonly-handoff-chat-N-addendum.md` | Chat N: items 9+10 verified (preserves the chat-M record + the filtered-empty fix). |
| `xcode-readonly-handoff-chat-O-addendum.md` | Chat O: item 8 (fan-out) verified — the §10 punch list COMPLETE. Pinned fan-out baselines. |
| `xcode-readonly-handoff-chat-P-addendum.md` | **Chat P — the CURRENT canonical state:** toggle tests verified, config-timing determination, open item 3 closed, the `refresh_file_issues` anomaly recorded. |
| `xcode-readonly-chat-*-verification-prompt.md`, `xcode-readonly-chat-XY-mini-prompts.md`, `xcode-readonly-handoff-chat-K-prompt.md` | Chat prompts (verification suites), not state. |

**Reading order for deep context:** P (current state) → O/N (fan-out + filters) → L/K/J (pivot) → H (routing/cache) → main handoff (original design + fix history).

---

## 12. Maintenance checklist (summary)

Before shipping any change:

- [ ] Edits batched (each edit unloads the current chat → fresh chat needed to test).
- [ ] `bridge.ts` `withTimeout` still in ORIGINAL form (if touched).
- [ ] `run()` filtered-empty check + `blockedDirs` still read `rawWindows` (if touched).
- [ ] `run()` still derives `structureNames` parallel to `projectDirs` and passes it to `assertScopedPath` (if touched — defect-F1 wiring; §8 invariant 14).
- [ ] Read-back diffed against the pre-write backup — unchanged sections byte-identical.
- [ ] Bundle grepped: new markers present, known-bad fragments absent, invariants intact (`parameters: {}` ×5, `labelSource: true` ×9, sanitizer/matcher/routing markers, `structureNameFromWorkspace`) — marker lists in TESTING.md §6.
- [ ] No window cache reintroduced; no undeclared-param force-injection; no roots config re-added.
- [ ] Invariants §8 respected; untestable branches §9.2 / TESTING.md §5 not mistaken for bugs.
- [ ] Any changed observable wording updated in TESTING.md §4 (and what it superseded recorded).