# MAINTENANCE.md — xcode-readonly

What the code does, why it is shaped this way, and what not to break. Read
[TESTING.md](TESTING.md) for how to verify a change.

**State (1.0.1):** feature-complete. 1.0.0 was verified live in LM Studio and
Goose 1.63; 1.0.1's zod 4 change still needs a live LM Studio check (§9.5).
Not yet published to npm or the LM Studio Hub. Open items are in §9.

---

## 1. Overview

A read-only wrapper over Xcode's MCP server (`xcrun mcpbridge`, Xcode 26.3+),
with two front ends over one core:

```
LM Studio ── @lmstudio/sdk (toolsProvider.ts) ──┐
                                                ├── src/core ── bridge.ts ── xcrun mcpbridge ── Xcode
MCP clients ── stdio (src/mcp/server.ts) ───────┘
```

The read-only guarantee is **enforcement by omission**: `src/core/toolSpecs.ts`
lists only read-only tools, so `XcodeWrite`, `XcodeUpdate`, `XcodeMakeDir`,
`XcodeRM`, `XcodeMV`, `BuildProject`, `RunProject`, `RunAllTests`,
`RunSomeTests` and `ExecuteSnippet` are never registered with either client.
Gated tools whose toggle is off are likewise not registered. Both front ends
consume the same table and the same runner, so the curation can't drift
between them.

The bridge connection is one persistent MCP session, spawned lazily on first
use (`ensureBridge`) and reused.

---

## 2. Working on it

### Build and run

```bash
npm install
lms dev -i                 # LM Studio: bundle to .lmstudio/dev.js, install, watch
npm run build              # MCP server: tsc → dist/
```

- `lms dev` generates `.lmstudio/entry.ts` and `.lmstudio/dev.js`; don't edit
  either. It always imports `src/index.ts`; the `main` field in
  `package.json` is not used by `lms`.
- **esbuild does not type-check.** A green `lms dev` proves nothing; run
  `npx tsc --noEmit` and the self-checks (TESTING §1).
- Every source edit unloads the plugin from open LM Studio chats, so test in
  a new chat. Batch related edits.

### Review discipline

Several regressions in this project's history compiled cleanly and were only
caught by reading the diff. Before committing:

1. Read the full `git diff`. Unchanged regions must be unchanged; large
   rewrites of `bridge.ts` or `runner.ts` deserve a line-by-line read.
2. For any condition you add or change, check which variable it reads, not
   just that it is present. (A filtered-empty check once compared two values
   derived from the same filtered list and could never fire; §8 item 12.)
3. If an observable string changes, update TESTING §4.

### `withTimeout`

`withTimeout` in `bridge.ts` must declare `timer` outside the promise executor
and clear it in `Promise.race([...]).finally(...)`. A rewrite that moved the
cleanup into the executor (`timeout.finally(...)`) threw a TDZ
`ReferenceError` on every call and still compiled.

### Packaging

- `npm pack` runs `prepack` → `tsc`. The `files` whitelist (`dist`,
  `manifest.json`, `README.md`, `LICENSE.md`) is required: `dist/` is
  gitignored, and without the whitelist npm would honor `.gitignore` and ship
  no code.
- `bin` → `dist/mcp/bin.js`. tsc preserves the shebang. `server.ts` only
  auto-starts under `require.main === module`, so importing it (tests) has no
  side effects; `bin.ts` calls `main()` explicitly.
- `@lmstudio/sdk` is a devDependency, so npm consumers of the MCP server get
  only `@modelcontextprotocol/sdk` and `zod`. LM Studio builds from source
  with dev dependencies installed.
- After any `package.json` change: `npm install` (LM Studio relies on
  `package-lock.json`), then the TESTING §1 gates.

### Releasing

1. Bump `version` in `package.json`, run `npm install` to update the lock
   file, and set `SERVER_VERSION` in `src/mcp/server.ts` to match.
2. Run TESTING §1, and at least SR1, SR3 and SR10 live.
3. `npm pack` and install the tarball into a scratch prefix to confirm the
   bin starts.
4. Publish: `npm publish` for the MCP server, `lms push` for the LM Studio Hub
   (`manifest.json` owner is `w3woody`; bump `revision` if the Hub requires
   it).

---

## 3. File map

| File | Role |
|---|---|
| `src/index.ts` | LM Studio entry: registers config schematics and the tools provider. |
| `src/config.ts` | LM Studio sidebar schema: caps, the two project filters, five toggles. |
| `src/toolsProvider.ts` | LM Studio adapter: sidebar config → `ResolvedConfig` → runner; registers tools with `rawFunctionTool` (§9.5). |
| `src/mcp/server.ts` | MCP adapter: `buildServer(config)` registers the same tools on an `McpServer`; `main()` connects stdio. |
| `src/mcp/configEnv.ts` | `XCODE_RO_*` env vars → `ResolvedConfig`. Pure; tested by `mcp-selfcheck.ts`. |
| `src/mcp/bin.ts` | The `xcode-readonly` executable. |
| `src/core/toolSpecs.ts` | The tool table and `selectTools(config)`. Array order is the order the model sees. |
| `src/core/runner.ts` | `run()` (the per-call pipeline, §5.2), `runProjectsReport()`, labels and notes. |
| `src/core/types.ts`, `util.ts` | `ResolvedConfig`, `ToolSpec`, `RunSpec`; `numOr`, `templateText`. |
| `src/bridge.ts` | MCP client, schema cache, argument mapping, window listing and parsing, routing, tab recovery, `friendlyError`. The file with the most accumulated fixes. |
| `src/pathGuard.ts` | Canonicalization, the boundary check (`assertScopedPath`), structure-path resolution. |
| `src/fanOut.ts` | Path-less multi-project glob/grep/ls with per-project summaries. |
| `src/toolMap.ts` | Argument-name aliases for schema drift; `SEND_ABSOLUTE_PATHS`. |
| `src/truncate.ts` | Head truncation with markers naming the setting to raise. |

`tsconfig.json` uses `module: NodeNext` so dynamic `import()` of the
ESM-first MCP SDK is preserved rather than downleveled to `require`. Don't
change it.

---

## 4. Access boundary

**Open = accessible.** The projects open in Xcode are the boundary. There is
no roots configuration: an earlier `allowedProjectRoots` setting only checked
inputs, and with several windows open Xcode routed calls to the frontmost
window, so other projects' data leaked through. Don't reintroduce it.

```
effective = open ∩ allowedProjects − excludedProjects
```

- The key for a project is `canonicalProjectDir(workspacePath)`: the
  realpath of the directory containing the `.xcodeproj`/`.xcworkspace`. The
  guard, filters, report and fan-out all use it.
- **Duplicate windows** of one project count as one project.
- **Excluded projects are invisible**: they never appear in a report,
  refusal or note. That is the point of the feature (a sensitive project left
  open).
- **Allowed projects** narrow the open set; empty means all.
- Filter entries may be the project dir or its workspace file; both normalize
  to the same key. A typo silently filters nothing; `xcode_projects` shows the
  result.
- **All filtered out** (projects open, none effective): every call that needs
  the boundary, path-less ones included, fails with `noAccessibleProjectsError`.
  This must be decided on the raw inventory (§8 item 12).
- **Nested projects:** `assertScopedPath` takes `blockedDirs` (open but
  filtered-out project dirs) and refuses a path inside one even when it is
  also inside an effective project.

---

## 5. Request pipeline

### 5.1 `run(spec, args)` in `core/runner.ts`

1. If the tool has path args, defaults a path, or is labeled, list windows
   fresh. (`documentation_search` and `xcode_list_windows` skip this.)
2. Keep `rawWindows`; apply filters to get the effective windows;
   derive `projectDirs` and, in parallel, `structureNames` (Xcode's project
   name per project, for structure-path resolution).
3. If filters are active, compute `blockedDirs` from `rawWindows`; if
   `rawWindows` is non-empty and nothing is effective, throw
   `noAccessibleProjectsError`.
4. If the tool fans out, the model gave no path, and 2+ projects are
   effective → `runFanOut` and return.
5. Scope each path arg with `assertScopedPath` and rewrite it absolute. A
   missing path on a `defaultPathToRoot` tool becomes `projectDirs[0]`
   (`XcodeLS` requires a path).
6. Routing: `explicitPath` is the first path the **model** supplied (judged on
   the original args), `fallbackPath` is `projectDirs[0]`.
7. `mapArgs` → `callBridge` (§5.2).
8. Truncate. If labeled, `routeCall` lists windows again and the label/notes
   are prepended. Labeling never blocks or reroutes.
9. Errors become `Error: …` text: `PathError` messages verbatim, everything
   else through `friendlyError`. The runner never throws, which is why the MCP
   server returns errors as plain text without `isError`.

### 5.2 `bridge.ts`

- **`mapArgs`** resolves each argument name against the live cached schema
  (`resolveArg` + `ARG_ALIASES`), erroring with the real parameter names if
  none match. With an `explicitPath`, it lists windows fresh and requires
  `pickWindowFor` to find one; otherwise it refuses (TESTING §4.12) rather
  than let Xcode pick the frontmost window. If the listing fails or is empty,
  that check is skipped. `tabIdentifier` is injected only if the schema
  declares or mentions it.
- **`callBridge`** runs the call with a timeout. A "tab required" error starts
  the recovery ladder; a stale-session error gets one reset and retry.
- **Recovery ladder** (`recoverFromTabRequired`, at most three more calls and
  one reset): re-list and inject; reset the session and retry without
  injection; re-list under the new session and inject. If all fail, the
  error says what was tried and whether the schema declares `tabIdentifier`.
- **`listWindows`** is never cached. Xcode's window set changes under you;
  a cache either refuses a newly opened project or lets a closed one through
  with a dead tab id.
- **`extractWindows`** parses the listing (JSON first, then the line regex on
  the decoded `message`) and sanitizes every entry. Garbage parses to `[]`,
  which skips the strict check rather than blocking valid paths.
- **`pickWindowFor`**: a hint is compared with two forms of each workspace,
  the path without its `.xcodeproj` suffix and its containing directory
  (needed because the `.xcodeproj` often sits inside the project folder).
  Matches rank by tier, then depth: a window whose project contains the hint
  beats a looser match (hint is an ancestor of, or beside, the workspace),
  and within a tier the deepest workspace wins; ties keep inventory order.
  Explicit paths must match; path-less calls take the single window, else the
  fallback hint's best match. The tiering fixed nested projects
  (`Repo/Outer.xcodeproj` + `Repo/Sub/Inner.xcodeproj`), where depth alone
  sent hints at the outer root to the inner project.
- **`routeCall`** uses the same picker for labels only and never throws.

### 5.3 Paths (`pathGuard.ts`)

Every input is realpath-canonicalized and must be inside an effective project
dir and not inside a blocked one, which refuses `..` and symlink escapes.
Relative inputs are tried, in order, against:

1. each project dir, then its parent (preferring a candidate that exists);
2. for inputs starting with `<structureName>/`, the remainder against the
   project dir (defect F1, see §7 fact 3);
3. otherwise the first in-bounds candidate, even if it doesn't exist yet.

Upstream receives absolute paths (`SEND_ABSOLUTE_PATHS = true`).

---

## 6. Tools

See the README tool table. Implementation notes:

- `xcode_projects` is built by the runner from the window list
  (`runProjectsReport`), not passed through.
- Labeled: the four file tools and all gated tools except
  `xcode_list_windows`. Unlabeled by design: `documentation_search` (local,
  no window), `xcode_projects`, `xcode_list_windows` (raw, so it stays
  comparable to TESTING §4.1), and all errors.
- `xcode_glob`, `xcode_grep`, `xcode_ls` fan out; `xcode_grep` and `xcode_ls`
  default their path to the first project.
- `tabIdentifier` is never exposed to the model.
- Arg-less tools declare `parameters: {}`. Both adapters build
  `z.object(parameters)`; a missing value fails only at call time, after the
  tool has registered. `selfcheck.ts` pins this.
- The MCP server answers `server/discover` (sent first by Goose 1.63+) with
  the SDK's default `-32601`, which makes Goose fall back to `initialize`.
  No custom handler is needed; `mcp-selfcheck.ts` pins it.

---

## 7. Xcode behavior the code depends on

1. **`XcodeListWindows`** returns `{"message": "* tabIdentifier: <id>,
   workspacePath: <path>\n…"}`, one line per window, JSON-escaped. Error
   messages echo the same lines unescaped; both are parsed.
2. **The `.xcodeproj` often sits inside the project folder**
   (`…/App/App.xcodeproj`), so matching uses the containing directory.
3. **Structure paths.** File tools return paths of the form
   `<project name>/<path relative to the folder containing the workspace>`,
   where the project name is the workspace file's basename without extension.
   They accept absolute paths too, which is why we send absolute paths. When
   the project name equals the containing folder's name, resolving against
   the parent dir reconstructs the path; when it doesn't
   (`my-repo/MyApp.xcodeproj`), only the structure-name rule
   (§5.3 step 2) does. If both readings exist on disk, step 1 wins.
4. **`tabIdentifier` is enforced at runtime** even when the schema doesn't
   mark it required. The error wording varies, so `isTabRequiredError` matches
   several phrasings; the error also lists open windows.
5. **Without a tab, Xcode may answer from the frontmost window.** This is why
   routing is strict and results are labeled.
6. **Tab ids change** when Xcode restarts.
7. **`XcodeGrep` with no matches** puts the string `"No matches found"` in
   `results` instead of an empty array.
8. **Result shapes** parsed by `fanOut`: glob `{matches, pattern, searchPath,
   totalFound, truncated}`; grep `{matchCount, message, pattern, results,
   searchPath, truncated}`; ls `{items, message, path}`.
9. **One window per project.** The tested Xcode won't open a project twice.
10. **Case differences** in paths are absorbed by realpath on a
    case-insensitive volume.
11. **`XcodeRefreshCodeIssuesInFile` rejected an absolute path** that
    `XcodeRead` accepted (§9.1(b)).
12. **`XcodeLS` entries are relative to the listed directory**, not structure
    paths, so they don't round-trip bare. The result's `path` field supplies
    the prefix.

---

## 8. Invariants

1. Write/execute tools are never in the tool table; gated tools are absent,
   not refused, when off.
2. `tabIdentifier` is never model-visible, and never injected when the schema
   doesn't declare it.
3. No window cache, not even with a TTL.
4. A bad window parse yields `[]`, never a list that blocks valid paths.
5. Labels can under-claim (`UNKNOWN`) but never name the wrong project.
6. Excluded projects never appear in any output.
7. Empty filters behave exactly as no filters.
8. Duplicate windows are one project.
9. Absolute paths upstream (`SEND_ABSOLUTE_PATHS = true`); the `false`
   branch (`toProjectRelative`) is an escape hatch if Xcode stops accepting
   them.
10. Annotation never gates; the security check is in `mapArgs`.
11. Fan-out covers the effective set, one call per project; one project's
    failure is reported inline and doesn't fail the call.
12. The filtered-empty check and `blockedDirs` read `rawWindows`, not the
    filtered list.
13. Structure-name candidates are bounds-, blocked- and existence-checked like
    every other candidate and run after the plain bases; a nonexistent one is
    never used as the fallback. `selfcheck.ts` pins this.
14. Explicit routing ranks containment before depth (§5.2).
    `routing-selfcheck.ts` pins this.

---

## 9. Open items

### 9.1 Known defects (not fixed)

- **(a)** Fan-out shows `0 matches: No matches found` for a project with no
  grep hits (§7 fact 7). Fix: treat `matchCount === 0` as an empty file list.
- **(b)** `refresh_file_issues` gets "File not found in project structure"
  for an absolute path `xcode_read` accepts. The tool may need a structure
  path. Capture its live schema before changing anything.

### 9.2 Untestable branches

Listed in TESTING §5. They are code-verified; don't treat them as bugs.

### 9.3 Publishing

Not started. npm (`lms-plugin-xcode-readonly` was unregistered when last
checked) for the MCP server, `lms push` for the LM Studio Hub. Whether a
Hub install gets the devDependency `@lmstudio/sdk` is unverified.

### 9.4 Ideas

Mid- or tail-biased truncation; an audit log of calls.

### 9.5 zod 4 and the LM Studio SDK

- zod is pinned at 4.6.7 to clear GHSA-mrhx-c7xc-m3w5 (fixed in 4.6.6). Our
  schemas use no arrays, so exposure was low; the motivation is a clean
  `npm audit --omit=dev`.
- `@modelcontextprotocol/sdk` (1.32.2) accepts zod 3 or 4. With zod 4,
  `tools/list` no longer includes `additionalProperties: false`; behavior is
  unchanged since both strip unknown keys.
- `@lmstudio/sdk` (1.5.0, and 2.1.0) bundles zod 3. Its `tool()` wraps
  `parameters` in its own zod 3 `z.object`, so zod 4 schemas produce an empty
  JSON schema and every call throws `keyValidator._parse is not a function`.
- So `toolsProvider.ts` uses `rawFunctionTool` (marked experimental) with
  `z.toJSONSchema(z.object(params), { target: "draft-7" })`, which matches
  the old output, and validates arguments itself. If the SDK moves to zod 4,
  `tool()` can come back.
- Plain `npm audit` still reports the zod 3 inside `@lmstudio/sdk`; only
  LM Studio can fix that.
- **Owed:** a live LM Studio check of this path. The headless checks never
  load `@lmstudio/sdk`.

---

## 10. History

The development record (handoffs, per-chat addenda, verification prompts) is
in `Archive.zip` in the parent `plugins` folder, not in this repository. The
check ids in TESTING (K, M, O, SR) and terms like "chat-M fix" or "defect F1"
refer to it. The parts worth keeping are in this file and TESTING.md.
