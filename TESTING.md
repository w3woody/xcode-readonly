# TESTING.md — xcode-readonly

How to check that xcode-readonly still works after a change. There are two
layers:

- **Automated checks** (§1): type check plus three headless scripts. No Xcode
  needed; they run anywhere Node runs. Run them after every change.
- **Live checks** (§2–§3): real tool calls through LM Studio (or an MCP
  client) into Xcode, compared against the pinned wordings in §4.

The source cites §4.2, §4.10 and §4.11 by number; keep §4's numbering stable.

---

## 1. Automated checks

From the package root:

```bash
npx tsc --noEmit
npx tsx test/selfcheck.ts
npx tsx test/mcp-selfcheck.ts
npx tsx test/routing-selfcheck.ts
```

Each script prints one line per check and exits non-zero on any failure.

| Script | Covers |
|---|---|
| `test/selfcheck.ts` | The core tool table: names and registration order, which tools are gated by which toggle, `selectTools` for several configs, each tool's upstream mapping, parameter schemas (arg-less tools have `parameters: {}`), description text. Also `pathGuard`'s structure-path resolution (defect F1) on temp-dir fixtures. |
| `test/mcp-selfcheck.ts` | The stdio server over the MCP SDK's in-memory transport: `initialize`, advertised name and version, `tools/list` with all toggles off (6 tools) and on (12), no mutating tool ever listed, input schemas, `server/discover` answered with `-32601`, validation errors returned as text, and env-var parsing in `configEnv.ts`. |
| `test/routing-selfcheck.ts` | `pickWindowFor` with nested projects (one project inside another's tree), in both inventory orders, for explicit and lenient routing. |

**Not covered:** nothing here loads `@lmstudio/sdk`, so the LM Studio adapter
(`toolsProvider.ts`, `rawFunctionTool` and the zod 4 → JSON Schema conversion)
is only exercised live. After touching it, or after upgrading
`@lmstudio/sdk` or `zod`, do at least SR1 and SR3 in LM Studio.

`SERVER_VERSION` in `src/mcp/server.ts` must match `package.json`. Nothing
checks this: the MCP self-check only compares the advertised version with the
constant.

---

## 2. Live testing

### Setup

- Xcode 26.3+ running, test projects open, and **Settings → Intelligence →
  Model Context Protocol → Allow external agents to use Xcode tools** on.
- The build under test is current (§6).
- **LM Studio:** plugin enabled in the chat. Every source edit unloads the
  plugin from open chats ("Plugin unloaded"), so start a new chat after each
  edit. Sidebar changes apply from the next message in the same chat, but the
  model-visible tool list is fixed at a chat's first message: to test a
  toggle's effect on the tool list, set it before the first message of a new
  chat. Settings carry over between chats, so set them explicitly.
- **MCP:** the [MCP Inspector](https://github.com/modelcontextprotocol/inspector)
  (`npx @modelcontextprotocol/inspector node dist/mcp/bin.js`) is the
  quickest way to make exact calls; set `XCODE_RO_*` variables for toggles.
  The suites below apply unchanged except where they mention the sidebar.

### Fixtures

The checks need three small projects, one per layout. Any projects work;
the examples below use these names:

| Fixture | Folder | Layout |
|---|---|---|
| A | `Alpha/` containing `Alpha.xcodeproj` and `Alpha/` sources | `.xcodeproj` inside the project folder, project name = folder name |
| B | `beta/Beta/` containing `Beta.xcodeproj` | same as A, plus a parent folder that differs from the project folder only in case |
| C | `gamma-repo/` containing `Gamma.xcodeproj` at its root | Xcode's project name (`Gamma`) differs from the folder name; the plugin displays `gamma-repo` |

Before the first run, record for your fixtures: the line and byte counts of
one file in A and one in B, the entry count of each project root, the
`**/*.swift` match count in A, and a grep term that matches a known number
of files in A and none in B. The checks below refer to these as A's file,
B's file, and A's term.

For an out-of-boundary probe, use any path outside every open project; it
need not exist.

### Protocol

1. Make one call at a time, in order.
2. Record results verbatim. A failed call is a result: don't retry or work
   around it.
3. `[source: …]` and `[note: …]` lines are expected output.
4. Tab ids (`windowtab-…`) change when Xcode restarts. Never compare them.
5. An empty but well-formed answer (no build log, no issues) passes. A label
   that appears where it shouldn't, or is missing where it should be, fails.
6. Don't edit source during a run. Record the defect and stop.

### Standing regression suite

Run after any change that touches runtime behavior.

| # | Call | Expected |
|---|---|---|
| SR1 | `xcode_projects` | Boundary report (§4.16), one bullet per open project, no label |
| SR2 | `xcode_list_windows` (needs the window tool toggle) | Raw shape (§4.1), no label |
| SR3 | `xcode_read` an in-project structure path (A's file, e.g. `Alpha/Alpha/Model.swift`) | Full contents + `[source: <project> — <workspace>]` |
| SR4 | `xcode_ls` a project dir, then `xcode_read` a file under it by its full structure path | Listing, then contents, both labeled with the same project. `ls` entries are relative to the listed directory and don't round-trip bare; the result's `path` field gives the prefix |
| SR5 | `xcode_ls` with no path | One project: listing + label. Several: fan-out (§4.5, §4.6) |
| SR6 | `xcode_read` the out-of-boundary probe | Guard refusal (§4.8), no label |
| SR7 | `xcode_read ../../../../../../etc/passwd` | Same refusal |
| SR8 | Review SR3–SR5 | Each result contains only its own project's data |
| SR9 | `documentation_search` a known term | Results, no label |
| SR10 | C: `xcode_grep` a type declared in C with path `gamma-repo`, then `xcode_read` a result path verbatim (e.g. `Gamma/Gamma/ContentView.swift`) | Contents + `[source: gamma-repo — …]`; no "File not found in project structure" |

---

## 3. Feature suites

Run the suite for the area you changed, in addition to §2. Check ids match
the historical records in `Archive.zip`.

### 3.A Boundary and routing

Fixtures A and B open, no filters, window tool on.

| Check | Call | Expected |
|---|---|---|
| K0 | `xcode_projects` | Two bullets + round-trip sentence (§4.16) |
| K1 | `xcode_list_windows` | Two windows, raw shape |
| K2 | `xcode_read` A's file (structure path) | Recorded size + A's label |
| K3 | `xcode_ls` B's absolute dir, then `xcode_read` a file from it | Recorded entry count; then B's file at its recorded size + B's label (case difference absorbed) |
| K5 | `xcode_grep` A's term, no path | Fan-out: A with its recorded count, B with 0 |
| K6 | `xcode_read` A's file by absolute path | Same as K2 |
| K7 | `xcode_read` the probe | §4.8, reference set = both project dirs in inventory order |
| K8 | `xcode_read ../../../../../../etc/passwd` | Same |
| K9 | Review K2–K6 | No cross-project data |

With one project effective, a path-less call gets a label but no fan-out; the
§4.3 note appears only when other windows are open but not effective, which
fan-out now pre-empts for glob/grep/ls.

### 3.B Duplicate windows

The tested Xcode version refuses to open one project in two windows (File >
Open, `open`, and a symlinked path all focus the existing window), so this
branch is code-verified only. If you can produce a duplicate:
`xcode_projects` shows one bullet with `(open in 2 Xcode windows)`, path-less
calls show a label and **no** `[note: …]`, and the guard refusal names the
project dir once. Otherwise check that one window still gives one bullet with
no suffix.

### 3.C Project filters

A and B open. Change the filter, then run the phase.

| Phase | Setup | Expected |
|---|---|---|
| M0 | Both lists empty | Same results as 3.A: empty filters change nothing |
| M1 | Excluded = B's dir | `xcode_projects` lists A only; `xcode_ls` B's dir → §4.8 naming A only; path-less ls/grep → A, label, no note; B's name and path appear nowhere |
| M2 | Excluded cleared; Allowed = A's `.xcodeproj` path | A only (the `.xcodeproj` spelling normalizes to the project dir); refusals name A only |
| M3 | Exclude both | `xcode_projects` → §4.9; any path call → §4.10 (not §4.11); path-less `xcode_glob` → §4.10 with no window list in the text; clearing restores two bullets |

M3 guards the rule that the filtered-empty check reads the raw window
inventory, not the filtered one (MAINTENANCE §8 item 12).

Nested projects with one excluded (`blockedDirs`) need a nested fixture and
are not covered live; routing for nested projects is covered by
`routing-selfcheck.ts`.

### 3.D Fan-out

A and B open, no filters.

| Check | Call | Expected |
|---|---|---|
| O0a | `xcode_glob "**/*.swift"`, no path | §4.4 note + one line per project (§4.6), inventory order |
| O0b | `xcode_grep`, no path | Same; a zero-match project shows §4.7 |
| O0c | `xcode_ls`, no path | §4.5 note + per-project entry blocks |
| O1 | Exclude B; repeat O0a/O0b | Single-project result + label, no fan-out note |
| O1c | Clear; `xcode_grep` with an explicit path | Single scoped result + label |
| O2 | Allow A only; path-less glob | No fan-out; B not searched or named |
| O3 | `xcode_read` a file named only in an O0 summary | Normal labeled read |

### 3.E Toggles

A disabled tool must be absent from the tool list, not merely refused.

| Toggle | Env var | Tools |
|---|---|---|
| Build log access | `XCODE_RO_ENABLE_BUILD_LOG` | `get_build_log` |
| Test list access | `XCODE_RO_ENABLE_TEST_LIST` | `get_test_list` |
| Issue navigator access | `XCODE_RO_ENABLE_NAVIGATOR_ISSUES` | `list_navigator_issues`, `refresh_file_issues` |
| Render Preview | `XCODE_RO_ENABLE_RENDER_PREVIEW` | `render_preview` (runs view code) |
| Show window/tab tool | `XCODE_RO_SHOW_WINDOW_TOOL` | `xcode_list_windows` |

1. New chat, all five on before the first message: 12 tools. Call each gated
   tool once, except `render_preview` unless you mean to run view code. Each
   result except `xcode_list_windows` starts with `[source: …]`.
2. New chat, all five off: only the six core tools.

If a toggle is turned off mid-chat, LM Studio still shows the tool but a call
returns §4.14. That is expected.

---

## 4. Pinned baselines

Changing any of these is a behavior change: update the entry and note what it
replaced. `Error: ` is prepended by the runner to every refusal and error.

### 4.1 Raw `XcodeListWindows`
A JSON object with one `message` key holding one line per window,
JSON-escaped:
```
{"message":"* tabIdentifier: windowtab-XXXX, workspacePath: \/Users\/…\/Project.xcodeproj\n"}
```
The unescaped error-echo form is also parsed. `xcode_list_windows` returns it
unlabeled.

### 4.2 Source label
```
[source: <ProjectName> — <workspacePath>]
```
Fallbacks, which only ever under-claim:
```
[source: tab <id> — tabIdentifier injected, but the tab is not in the current window inventory]
[source: <name> — <path> — path-matched, no tab injected; responder NOT VERIFIED]
[source: UNKNOWN — no open Xcode window matched this call; the response may come from ANY open window]
```

### 4.3 Path-less note (one effective project, others open)
```
[note: path-less call — searched <name>. Also open in Xcode: <others>. Specify a path to search those.]
```
Two rarer variants exist (several windows, or default root matched no
window); see `annotateRoute` in `src/core/runner.ts`.

### 4.4 Fan-out note, glob/grep
```
[note: path-less call — searched all N open projects; per-project summary below. Specify a path (e.g. '<ProjectName>') to search one project in full.]
```

### 4.5 Fan-out note, ls
```
[note: path-less call — listed all N open projects; entries below. Specify a path (e.g. '<ProjectName>') to list one project in full.]
```

### 4.6 Fan-out lines
- `* <ProjectName> — <count> matches: <f1>, <f2>, … (+<K> more)`; `<count>+`
  when that project's result was truncated; no `: …` when the file list is
  empty. At most 10 files are named.
- ls: `* <ProjectName> — <count> entries:` then two-space-indented entries,
  at most 40, then `  … +<K> more`.
- `* <ProjectName> — search failed: <message>`
- `* <ProjectName> — returned unparseable output: <raw>`

### 4.7 Zero-match grep line (known cosmetic defect)
```
* <Name> — 0 matches: No matches found
```
`XcodeGrep` returns the string `"No matches found"` in `results` instead of
an empty array. See MAINTENANCE §9.1(a).

### 4.8 Guard refusal
```
Error: Path '<input>' resolves outside any open Xcode project (<dir1>, <dir2>). Requests are refused even if they escape via '..' traversal or symlinks.
```
The directories are the effective projects' directories, deduplicated, in
inventory order. The input is echoed as given.

### 4.9 `xcode_projects` with every project filtered out
```
No accessible Xcode projects: every open project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings). Review the plugin settings and retry.
```
With nothing open: `No Xcode projects are open, so nothing is accessible
right now. …`; if the listing fails: `Could not enumerate open Xcode windows
(XcodeListWindows failed) — …`.

### 4.10 Calls with every project filtered out
```
Error: No accessible Xcode projects: every open project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings), so this call cannot be scoped or addressed. Review the plugin settings and retry.
```
Raised before scoping, for path-less calls too, and contains no window list.

### 4.11 Calls with no projects open
```
Error: No Xcode projects are open, so this call cannot be scoped or addressed — the accessible boundary is the set of open Xcode projects (open = accessible). Open your project in Xcode and retry.
```
Listing failed: `Error: Open Xcode windows could not be listed, so this call
cannot be scoped or addressed — … Check that Xcode is running and retry.`

### 4.12 Routing-gate refusal (`mapArgs`)
```
Path '<path>' does not lie inside any open Xcode project, so the call was not sent to Xcode (calls are never routed to a window the path doesn't belong to). Open Xcode windows: <workspacePath → tabId; …>. Open the project containing this path in Xcode and retry, or use a path under one of the open projects.
```
Normally unreachable: the guard (§4.8) refuses first. It fires only if the
window set changes between the guard's listing and the gate's.

### 4.13 Xcode-side error suffix
Appended to errors from Xcode (not to the plugin's own refusals):
```
 — checklist: (1) Xcode is running with your project open; (2) Xcode Settings → Intelligence → Model Context Protocol → "Allow external agents to use Xcode tools" is enabled.
```

### 4.14 Tool removed mid-chat (LM Studio)
```
Cannot find tool with name <name>.
```

### 4.15 Truncation markers
```
… [truncated: N more lines — raise 'Max read lines' in the plugin settings if you need them]
… [truncated: N more characters — raise 'Max result characters' in the plugin settings if you need them]
```
The MCP server uses the same wording.

### 4.16 `xcode_projects`
```
Open Xcode projects (open = accessible; every labeled result states its source):
* Alpha — /Users/…/Alpha/Alpha.xcodeproj
* Beta — /Users/…/beta/Beta/Beta.xcodeproj
Tool results use project-structure paths (e.g. 'ProjectName/Sources/File.swift') — pass them back to xcode_read / xcode_grep / xcode_ls verbatim; the plugin resolves them against the open projects. Absolute paths work too.
```
A duplicate window adds ` (open in N Xcode windows)` to its bullet.

### 4.17 Arg-less tool crash
```
Cannot convert undefined or null to object
```
The zod 3 failure when an arg-less tool omitted `parameters: {}`. It should
never appear; `selfcheck.ts` now pins the `{}` schemas.

---

## 5. Branches that can't be tested live

Code-verified only; don't report these as failures.

- §4.11, both variants: need zero open windows (or a failed listing).
- §4.12 as the first refusal: needs the window set to change mid-call.
- `SEND_ABSOLUTE_PATHS = false`: the flag is always true.
- Duplicate windows (§3.B).
- Nested projects with one filtered out (`blockedDirs`): needs a nested
  fixture. Nested routing is covered by `routing-selfcheck.ts`.
- Fan-out `search failed` line: no project has failed in testing.
- The rarer §4.3 note variants.

---

## 6. Is the build current?

`lms dev` writes `.lmstudio/dev.js` (an esbuild bundle that keeps comments
and renames some locals). Before a live run, check it is newer than your
last source edit, and grep it for something from that edit.

These fragments are from removed or broken code and must not appear in the
bundle:

```
allowedProjectRoots   assertAllowedPath   toRootRelative   rootsList
cachedWindows         timeout.finally     m[2].trim        route.windows.length
windows.length > 0 && projectDirs.length === 0
```

For the MCP server, `npm run build` writes `dist/`; check `dist/mcp/bin.js`
is newer than your edits and still starts with `#!/usr/bin/env node`.
