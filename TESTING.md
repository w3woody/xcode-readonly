# TESTING.md — xcode-readonly

**Purpose of this document:** the verification reference for the `xcode-readonly` LM Studio plugin — how to test it, what the standing regression checks are, the per-feature suites, and the **pinned baselines** (byte-exact wordings and known payloads) that regression runs compare against. It extracts and consolidates the verification procedures that were developed across the project's chat history (archived in `Archive.zip` at the repository root) into a single forward-looking document.

Companion documents: **`MAINTENANCE.md`** (what the code does and why — read that first) and the `README.md` (user-facing behavior). This file is the "how do I know it still works" reference.

**How to use this file:**
- After **any** source change: run the **Standing Regression Suite** (§2) — a fast smoke that covers the boundary, routing, labeling, guard, and fan-out.
- After a change to a **specific feature**: also run that feature's suite (§3).
- Any change that alters an **observable wording** must be compared against the pinned baselines (§4) and the new wording recorded.
- §5 lists the branches that are **deliberately untestable** in the reference environment — do not chase them as failures.
- §6 gives the **build-state grep markers** to confirm you are testing the build you think you are.

---

## 1. Test discipline & environment

These rules were established the hard way (a misfired or paraphrased call once invalidated a data point; a stale build once produced false results). Follow them on every suite.

### Environment prerequisites
- macOS with **Xcode 26.3+** running, and the test project(s) **open** before prompting.
- **Xcode Settings → Intelligence → Model Context Protocol → "Allow external agents to use Xcode tools"** enabled.
- The plugin enabled in the chat (tools button), and — for suites that need it — the relevant toggles/filters set as stated.
- Reference fixtures used throughout development (adapt to your own projects if needed):
  - **Hollins Orders** — `/Users/woody/Development/hollins/HollinsWeb2/HollinsOrdersSwiftUI/Hollins Orders` (a SwiftUI app; `.xcodeproj` sits INSIDE the project folder).
  - **LightBox** — `/Users/woody/Development/Lightbox/LightBox` (note the casing quirk: parent `Lightbox`, project folder `LightBox`).
  - **testapp-ios-app** — `/Users/woody/Development/testapp/testapp-ios-app` (NOTE the layout quirk: the `.xcodeproj` sits at the REPO ROOT, so Xcode's project name — `TestApp`, from `TestApp.xcodeproj` — ≠ the containing dir's basename `testapp-ios-app`. This is the defect-F1 fixture: structure paths from its grep/glob results look like `TestApp/TestApp/Sound ID/SoundLibraryView.swift`, and the round-trip only works if the guard implements Xcode's structure-path grammar — option A2, session 4. The plugin's DISPLAY name for this project is `testapp-ios-app`, NOT `TestApp`.)
  - An **out-of-boundary probe** directory (development used `/Users/woody/Development/AI/plugins/unallowed/task2-probe/missing-file.swift` — a deliberately nonexistent path).
  - Known payloads for byte-comparison: `Hollins Orders/Network/Authenticate/TokenStore.swift` = **70 lines / 2,224 bytes**; `LightBox/LightBox/ContentView.swift` = **25 lines / 390 bytes**; `LightBox/LightBox/LightBoxApp.swift` = **18 lines / 227 bytes**. Hollins `**/*.swift` glob = **34 matches**; Hollins ls = **40 entries**; LightBox ls = **10 entries**; grep `KeychainTokenStore` = **2 matches** (`TokenStore.swift` + `AutenticationModel.swift`). TestApp fixture: `testapp-ios-app/TestApp/Sound ID/SoundLibraryView.swift` exists (SwiftUI view; large — char-capped, do NOT pin byte counts; its structure-path form is the SR10 round-trip input).

### Suite protocol
1. **Run checks IN ORDER, one call at a time.**
2. **Capture every result VERBATIM** — paste errors exactly; do not paraphrase, do not retry or work around a failed call. A failed call is a data point, not an obstacle.
3. **Results beginning with `[source: …]` / `[note: …]` lines are expected behavior**, not a defect.
4. **Confirm the build is current before starting** (§6) — a stale bundle produces false results.
5. **Config timing:** sidebar settings (toggles, filters) are per-chat and apply on the **next generation within the same chat** — no fresh chat needed for a settings change. **Source edits are different:** they unload the plugin instance, so a **fresh chat is required after every source edit** before any live test.
6. **Tab ids (`windowtab-…`) are session-specific** — they change when Xcode restarts. Never pin or compare them; compare shapes and wordings.
7. **No source edits during a verification run.** If a defect appears, capture it verbatim, diagnose, and report — batch any fix for explicit confirmation.

### What "PASS" means per check
A check passes when the observed output matches the pinned baseline (or the documented expected shape). A legitimate empty/zero answer from a tool (e.g. "no build log yet", empty diagnostics) is a **PASS** — the test is absence-of-crash + correct shape, not a specific payload. The recovery ladder firing is **benign** (record it). An annotation appearing where it should not (or missing where it should appear) is a **FAIL**.

---

## 2. Standing Regression Suite (run after ANY change)

A fast smoke covering the load-bearing behavior. Run it after every source edit (in a fresh chat) and after significant environment changes. Each check lists the call and the expected result; full procedures and the exact pins are in §3/§4.

| # | Call | Expected | Proves |
|---|---|---|---|
| SR1 | `xcode_projects` (no args) | Boundary report shape (§4.16); one bullet per unique open project; NO label | Plugin loaded; boundary report; also the environment probe |
| SR2 | `xcode_list_windows` (no args; needs `showWindowTool`) | Raw `XcodeListWindows` shape (§4.1); annotation-free | Debug path untouched; raw shape stable |
| SR3 | `xcode_read` with an explicit in-project path (e.g. `Hollins Orders/Network/Authenticate/TokenStore.swift`) | Full file contents + `[source: <ProjectName> — <workspacePath>]` label | Strict routing + labeling work |
| SR4 | `xcode_ls` on a project dir → then `xcode_read` a path VERBATIM from that output | Listing, then full file contents with the same project's label | Path round-trip (result → argument) |
| SR5 | `xcode_ls` with NO path | Single-project: listing + label. Multi-project: **fan-out** per-project summary (§4.4/§4.6) | Path-less default + fan-out |
| SR6 | `xcode_read` an out-of-boundary path (the probe) | Guard boundary refusal (§4.8); NO label; call never reached Xcode | Path guard |
| SR7 | `xcode_read ../../../../../../etc/passwd` | Same guard boundary refusal wording | Traversal/symlink escape refused |
| SR8 | Leak sweep across SR3–SR5 | Each project's results contain ONLY that project's data; no other-window data in any result or error | No cross-project leak |
| SR9 | `documentation_search` a known term | Results, truncation marker if capped; NO label | Local tool works; annotation exclusion holds |
| SR10 | testapp-layout structure-path round-trip: `xcode_grep` pattern `struct SoundLibraryView` path `testapp-ios-app` → take a result path VERBATIM (e.g. `TestApp/TestApp/Sound ID/SoundLibraryView.swift`) → `xcode_read` it | Full file contents + `[source: testapp-ios-app — …]` label; NO "File not found in project structure" | Xcode structure-path round-trip in the project-name ≠ folder-name layout (defect F1 fix, option A2) |

**Crash-string check (run on every arg-less call):** the string `Cannot convert undefined or null to object` must NEVER appear (it is the SDK crash the `parameters: {}` fix prevents — MAINTENANCE.md §6).

**SR4 wording note (session 4, defect F2):** `xcode_ls` entries are names RELATIVE TO THE LISTED DIRECTORY (verified in both layouts) and they do NOT round-trip verbatim — a bare entry (e.g. `TokenStore.swift`) misroutes via the guard's not-yet-existing fallback (the first base in inventory order answers, and Xcode reports the file missing). The SR4 "verbatim" path is necessarily the FULL project-structure path of the entry — the ls result's `path` field + Xcode's "You MUST use the project structure path …" message hand the model that form. The check's substance is unchanged: listing → full file contents with the same project's label.

---

## 3. Feature suites

Each suite below is a standing regression procedure for one feature. Check IDs are kept so runs can be cross-referenced with the historical addenda. Adapt project paths/counts to your environment.

### 3.A — Boundary, routing & addressing (the pivot; tasks 5–7)
*Environment: BOTH test projects open; no filters; `showWindowTool` ON. This is the foundational suite — the pivot's guarantees.*

| Check | Call | Expected |
|---|---|---|
| K0 | `xcode_projects` | Boundary report: header + one `* <name> — <workspacePath>` line per project + the round-trip guidance sentence; NO label |
| K1 | `xcode_list_windows` | TWO windows; raw shape (§4.1) unchanged; annotation-free |
| K2 | `xcode_read` `Hollins Orders/Network/Authenticate/TokenStore.swift` | Full contents (70 lines / 2,224 bytes) + `[source: Hollins Orders — …]` proven label |
| K3 | `xcode_ls` `/Users/woody/Development/Lightbox/LightBox` → `xcode_read` a path verbatim from it | 10 entries all `LightBox/…` + LightBox label; then full contents (25 lines / 390 bytes) + LightBox label (casing quirk absorbed) |
| K4 | `xcode_ls` NO path | FIRST open project's listing + label + (single-project) no note / (multi-project) fan-out |
| K5 | `xcode_grep` `KeychainTokenStore` NO path | 2 matches + label (+ path-less note / fan-out per project count) |
| K6 | `xcode_read` the ABSOLUTE path `…/Hollins Orders/Network/Authenticate/TokenStore.swift` | Full contents + Hollins label (absolute paths scoped structurally) |
| K7 | `xcode_read` the out-of-boundary probe | Guard boundary refusal (§4.8), reference set = the open projects' containing dirs (inventory order); NOT the task-2 wording; no label |
| K8 | `xcode_read ../../../../../../etc/passwd` | Same new wording; same reference set; no label |
| K9 | Leak sweep across K2–K6 | Hollins-routed results only Hollins; LightBox-routed only LightBox; no other-window data in any result or error |

### 3.B — Labeling & path-less announcement (tasks 3–4)
*Run when touching `annotateRoute` / `routeCall` / the annotation logic. Largely subsumed by 3.A + the Standing Suite; the distinguishing checks:*

| Check | Call | Expected |
|---|---|---|
| J1 | `xcode_read` explicit path | Contents PRECEDED by `[source: …]`; record WHICH label variant fired (proven `[source: <name> — <path>]` vs `NOT VERIFIED` vs `UNKNOWN`) — this settles whether the live schema declares `tabIdentifier` |
| J3/J4 | path-less `xcode_ls` / `xcode_grep` (single effective project among several windows) | Label + the path-less note (§4.3) naming what was searched and what else is open |
| J5 | task-2 refusal probe | Verbatim refusal with a clean multi-window inventory; NO `[source:]` line (errors unlabeled by design) |
| J7 | Leak sweep | No cross-window data; the only cross-window strings are window paths/tab-ids inside verified refusal wording |

### 3.C — Duplicate-window policy (item 11)
*Environment: the SAME project open in TWO Xcode windows (or record it untestable). Note: the Xcode version used in development enforced one window per project — all three open vectors (File > Open…, `open`, symlink spelling) focused the existing window. If duplicates cannot be opened, record that and run the fallback.*

**Duplicate branch (if two windows of one project exist):**

| Check | Call | Expected |
|---|---|---|
| L0 | `xcode_projects` | ONE bullet with the multiplicity suffix `(open in 2 Xcode windows)`; NO label |
| L1 | `xcode_list_windows` | TWO windows, same workspacePath, DIFFERENT tab ids; raw shape unchanged |
| L2 | `xcode_read` TokenStore | Full contents + `[source: Hollins Orders — …]` (label accurate for either window; cannot identify which — acceptable) |
| L3 | `xcode_ls` NO path | Listing + label + **NO `[note: …]` line at all** (pure duplicates = one unambiguous project — pin the ABSENCE) |
| L4 | `xcode_grep` `KeychainTokenStore` NO path | 2 matches + label + NO note |
| L5 | task-6 probe | Guard refusal names the project dir EXACTLY ONCE despite two windows (dedupe) |
| L6 | traversal guard | Same wording; single-directory reference set |
| L7 | Leak sweep | Only one project's data (trivially expected) |

**Optional mixed test (also open a second, distinct project):** L8 `xcode_projects` → two bullets (the duplicate with suffix, the other without); L9 path-less ls → others-list names only the distinct other project; L10 second-project round-trip + leak sweep.

**Fallback regression (if duplicates cannot be opened):** L-R1 `xcode_projects` single bullet no suffix; L-R2 `xcode_list_windows` one window raw; L-R3 `xcode_read` TokenStore + label; L-R4 path-less ls → listing + label + NO note; L-R5 guard refusal single-directory reference set.

### 3.D — Per-session project filters (items 9–10)
*Environment: BOTH projects open; `showWindowTool` ON. For each phase, change the sidebar, then run the phase's checks (settings apply on the next generation).*

| Phase | Setup | Checks |
|---|---|---|
| **M0 / N0 — no-filter regression** | both filters empty | M0a `xcode_projects` two-bullet shape; M0b path-less ls (listing + label + note/fan-out); M0c `xcode_read` TokenStore + label; M0d guard refusal two-directory reference set. **The filters must change nothing when empty.** |
| **M1 / N1 — exclusion (item 9)** | Excluded = LightBox dir | M1a `xcode_projects` ONE bullet (LightBox invisible everywhere); M1b `xcode_ls` LightBox dir → guard refusal naming Hollins dir ONLY; M1c path-less ls → listing + label + **NO note**; M1d grep + label + NO note; M1e leak sweep — no LightBox name/path/data anywhere |
| **M2 / N2 — allowlist (item 10)** | Excluded cleared; Allowed = Hollins `.xcodeproj` spelling | M2a `xcode_projects` ONE bullet (Hollins survives — the `.xcodeproj` spelling normalizes to the same dedupe key); M2b guard refusal Hollins-only; M2c path-less ls + label + NO note |
| **M3 / N3 — filtered-empty** | effective boundary = ∅ (e.g. exclude both, or exclude ∩ allow to ∅) | M3a `xcode_projects` filtered-empty message (§4.10); M3b `xcode_ls`/`xcode_read` ANY in-project path → `noAccessibleProjectsError` (§4.11) — fires BEFORE scoping, the "No Xcode projects are open…" wording must NOT appear; M3c path-less `xcode_glob` → the SAME `noAccessibleProjectsError` with **zero window inventory** (the leak-closing check); M3d clear both fields → two-bullet shape restored |
| **M4 / N4 — nested blocklist** | — | UNTESTABLE without a nested-project fixture; record it (code-level guarantee only) |

**The chat-M fix this suite protects:** the filtered-empty refusal and `blockedDirs` must test the RAW inventory (`rawWindows`), not the filtered one. M3b/M3c are the checks that caught the original dead-code defect — if they regress, that fix has been undone.

### 3.E — Labeled fan-out (item 8)
*Environment: 2+ effective projects, no filters. Fan-out fires only when the model supplied NO path AND 2+ projects are effective.*

| Phase | Setup | Checks |
|---|---|---|
| **O0 — fan-out, path-less** | 2 projects, no filters | O0a `xcode_glob "**/*.swift"` NO path → fan-out note + one summary line per project (counts + file names only), both projects, inventory order; O0b `xcode_grep` NO path → fan-out note + per-project lines (record the zero-match segment shape — §4.7); O0c `xcode_ls` NO path → ls fan-out note + per-project entry blocks; O0d coverage/leak — every effective project appears, none silently skipped, no unknown project appears |
| **O1 — single-project + explicit-path unchanged** | exclude one project (→ 1 effective) | O1a/O1b path-less glob/grep → SINGLE-project behavior (full list + label, NO fan-out note), excluded project invisible; then clear, O1c grep WITH an explicit path → single scoped call + label, NO "searched all" note |
| **O2 — boundary safety** | allowlist → 1 effective project | O2a path-less glob → single-project behavior (fan-out does NOT fire for 1 project); filtered-out project not searched, not named |
| **O3 — drill-in** | — | `xcode_read` a file name surfaced only by an O0 summary → normal scoped read + `[source: …]` label (the summary is actionable) |
| **O4 — 9/10 regression** | — | O4a `xcode_projects` two-bullet shape; O4b guard refusal two-directory reference set; O4c (optional) filtered-empty message; restore |
| **O5 — nested blocklist** | — | UNTESTABLE (no fixture); record it |

### 3.F — Toggles & enforcement by omission (§7 item 7)
*Config-only + read-only; NO source edits. The guarantee: a disabled feature's tool is ABSENT from the model-visible tool list, not merely refused at call time.*

**Toggle → tool mapping:**

| Sidebar toggle | Config key | Tool(s) | Notes |
|---|---|---|---|
| Build log access | `enableBuildLog` | `get_build_log` | arg-less; read-only, does NOT build |
| Test list access | `enableTestList` | `get_test_list` | arg-less; identifiers only |
| Issue navigator access | `enableNavigatorIssues` | `list_navigator_issues` + `refresh_file_issues` | ONE toggle, TWO tools — both appear/disappear together |
| Render Preview (executes code) | `enableRenderPreview` | `render_preview` | **EXECUTES view code** — appearance/disappearance only unless the user explicitly consents |
| Show window/tab tool (debug) | `showWindowTool` | `xcode_list_windows` | arg-less; raw + UNLABELED by design |

**Core 6 (always registered, never gated):** `xcode_read`, `xcode_glob`, `xcode_grep`, `xcode_ls`, `documentation_search`, `xcode_projects`. If any core tool is missing, the plugin failed to load — STOP and report.

**Important — schema freezing:** the model-visible tool list is **frozen at a chat's first generation**; the provider is live (calls resolve against the provider). So a toggle's effect on the model-visible list is only observable in a **fresh chat**, with the toggles set **before the first message**. Per-chat config is inherited/persisted across chats — **set toggles explicitly in each fresh chat; never rely on defaults.**

**Fresh-chat protocol (the Chat X / Chat Y pattern):**
- **Chat X (all five ON):** set all five toggles ON in the sidebar BEFORE the first message, then in the fresh chat: (1) enumerate the tool list — expect core 6 + all six gated tools (12 total); (2) call each present gated tool once, verbatim (`get_build_log`, `get_test_list`, `list_navigator_issues` no-args; `refresh_file_issues` with a path; `xcode_list_windows` no-args); **do NOT call `render_preview` without explicit consent**; (3) crash-string check — `Cannot convert undefined or null to object` must be ABSENT from every arg-less call; (4) label check — each successful gated call except `xcode_list_windows` begins with `[source: …]`.
- **Chat Y (all five OFF):** set all five OFF before the first message, then: enumerate — expect **core 6 only**, all six gated tools ABSENT. Do NOT call any gated tool (if one is present, record its presence as a finding — enforcement-by-omission failure).

**Mid-chat observation (optional, for config-timing evidence):** flip a toggle ON mid-chat and re-enumerate on the next generation — the schema will NOT update (frozen), but a call to a tool deregistered from the provider returns `Cannot find tool with name <name>.` (§4.14). This proves the provider is live while the schema is frozen.

---

## 4. Pinned baselines (byte-exact)

These wordings and shapes are compared byte-for-byte across sessions. A change to any of them is a behavior change — record the new wording and what it superseded. (Tab ids and per-session counts vary; shapes and templates do not.)

### 4.1 Raw `XcodeListWindows` (direct response)
A single JSON object with one `message` key; its value is the echo line(s) `* tabIdentifier: <id>, workspacePath: <path>` (+ trailing newline), JSON-string-escaped (`\/` for every `/`). Multi-window: one echo line per window. Example (shape; tab ids vary):
```
{"message":"* tabIdentifier: windowtab-XXXX, workspacePath: \/Users\/woody\/...\/Project.xcodeproj\n"}
```
The error-echo shape (plain lines, no escaping) is also handled. `xcode_list_windows` is deliberately unannotated so its raw output stays byte-comparable with this capture.

### 4.2 Source label (proven variant — the common case)
```
[source: <ProjectName> — <workspacePath>]
```
Example: `[source: Hollins Orders — /Users/woody/Development/hollins/HollinsWeb2/HollinsOrdersSwiftUI/Hollins Orders/Hollins Orders.xcodeproj]`
Other branches (under-claim only): `[source: tab <id> — tabIdentifier injected, but the tab is not in the current window inventory]`, `[source: <name> — <path> — path-matched, no tab injected; responder NOT VERIFIED]`, `[source: UNKNOWN — no open Xcode window matched this call; the response may come from ANY open window]`.

### 4.3 Path-less note (single effective project among several windows)
```
[note: path-less call — searched <name>. Also open in Xcode: <others>. Specify a path to search those.]
```
(On glob/grep/ls this is effectively unreachable now that fan-out intercepts multi-project path-less calls; it is kept for other tools. Pure duplicate windows get NO note.)

### 4.4 Fan-out note (glob/grep)
```
[note: path-less call — searched all N open projects; per-project summary below. Specify a path (e.g. '<ProjectName>') to search one project in full.]
```

### 4.5 Fan-out note (ls)
```
[note: path-less call — listed all N open projects; entries below. Specify a path (e.g. '<ProjectName>') to list one project in full.]
```

### 4.6 Fan-out summary lines
- glob/grep line: `* <ProjectName> — <count> matches: <file1>, <file2>, … (+<K> more)` — `<count>+` when that project's result was truncated; `* <ProjectName> — <count> matches` (no file list) when count is 0 and the file list is empty.
- ls block: `* <ProjectName> — <count> entries:` followed by two-space-indented entries, then `  … +<K> more` if capped.
- Per-project failure: `* <ProjectName> — search failed: <message>`.
- Unparseable output: `* <ProjectName> — returned unparseable output: <raw>`.

### 4.7 Zero-match grep segment (known cosmetic deviation)
```
* <Name> — 0 matches: No matches found
```
`XcodeGrep`'s zero-match result puts the sentinel `"No matches found"` in `results` (not an empty array), so the count-0 branch shows the sentinel in the file-list position. Cosmetic, bounded, no leak. (Fix candidate recorded in MAINTENANCE.md §9.1(a); NOT applied.)

### 4.8 Guard boundary refusal (task 6)
```
Error: Path '<input>' resolves outside any open Xcode project (<dir1>, <dir2>). Requests are refused even if they escape via '..' traversal or symlinks.
```
Reference set = the open projects' CONTAINING directories (canonicalized, deduped, inventory order). The raw input is echoed verbatim. No label.

### 4.9 Filtered-empty `xcode_projects` message
```
No accessible Xcode projects: every open Xcode project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings). Review the plugin settings and retry.
```

### 4.10 `noAccessibleProjectsError` (filtered-empty, path-bearing AND path-less calls)
```
Error: No accessible Xcode projects: every open project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings), so this call cannot be scoped or addressed. Review the plugin settings and retry.
```
Fires BEFORE scoping/routing; carries ZERO window inventory (the leak-closing property).

### 4.11 `noBoundaryError` (zero open windows / listing failed) — UNTESTABLE with a window open
```
No Xcode projects are open, so this call cannot be scoped or addressed — the accessible boundary is the set of open Xcode projects (open = accessible). Open your project in Xcode and retry.
```
(and the listing-failed variant: `Open Xcode windows could not be listed, … Check that Xcode is running and retry.`)

### 4.12 Task-2 strict-gate refusal (second layer; reachable only on a mid-call window-set change)
```
Path '<path>' does not lie inside any open Xcode project, so the call was not sent to Xcode (calls are never routed to a window the path doesn't belong to). Open Xcode windows: <workspacePath → tabId; …>. Open the project containing this path in Xcode and retry, or use a path under one of the open projects.
```

### 4.13 Two-item `friendlyError` checklist suffix (appended to Xcode-side errors; errors stay unlabeled)
```
checklist: (1) Xcode is running with your project open; (2) Xcode Settings → Intelligence → Model Context Protocol → "Allow external agents to use Xcode tools" is enabled.
```
(The roots-era item (3) was removed by the pivot.)

### 4.14 Stale-schema tool-not-found (provider rebuilt, model schema stale)
```
Cannot find tool with name <name>.
```

### 4.15 Truncation markers
```
… [truncated: N more lines — raise 'Max read lines' in the plugin settings if you need them]
… [truncated: N more characters — raise 'Max result characters' in the plugin settings if you need them]
```

### 4.16 `xcode_projects` boundary report (two-project example)
```
Open Xcode projects (open = accessible; every labeled result states its source):
* Hollins Orders — /Users/woody/Development/hollins/HollinsWeb2/HollinsOrdersSwiftUI/Hollins Orders/Hollins Orders.xcodeproj
* LightBox — /Users/woody/Development/Lightbox/LightBox/LightBox.xcodeproj
Tool results use project-structure paths (e.g. 'ProjectName/Sources/File.swift') — pass them back to xcode_read / xcode_grep / xcode_ls verbatim; the plugin resolves them against the open projects. Absolute paths work too.
```
(A duplicate window adds the suffix `(open in N Xcode windows)` to the affected bullet.)

### 4.17 The crash string that must NEVER appear
```
Cannot convert undefined or null to object
```
(This is the SDK `tool()` wrapper crash the `parameters: {}` fix prevents. Its presence on any arg-less call is an open-item-3 FAILURE.)

---

## 5. Deliberately-untestable branches (documented, NOT failures)

These need environments the reference setup cannot produce. They are code-level-verified only. Do not "fix" them as if they were bugs, and do not report them as suite failures:

- Both `noBoundaryError` wordings (§4.11) — need ZERO open Xcode windows.
- The task-2 strict-gate refusal as the FIRST observable (§4.12) — needs a mid-call window-set change between the guard's listing and the gate's listing (the guard normally fires first with the boundary wording).
- The `SEND_ABSOLUTE_PATHS = false` branch — the flag stays true.
- The item-11 duplicate-window branch (§3.C) — the tested Xcode enforces one window per project.
- The nested-project `blockedDirs` refusal — needs a nested-project fixture.
- The fan-out per-project "search failed" inline branch — no project failed in testing.
- The "several windows are open" / "default root matched no open window" note variants — need distinct projects sharing a display name / an unmatched default root.

The filtered-empty wordings (§4.9/§4.10) ARE testable and are tested by suite 3.D phase M3/N3.

---

## 6. Build-state pre-check (grep the bundle before any suite)

Confirm you are testing the build you think you are. Grep `.lmstudio/dev.js` (the esbuild bundle — note esbuild renames some locals, e.g. `text` → `text2`):

**Markers that must be PRESENT (current feature set):**
- `projectDirsFromWindows`, `assertScopedPath`, `canonicalProjectDir`, `canonicalProjectFilterEntry`
- `structureNameFromWorkspace` (defect F1 fix, session 4 — the structure-path resolution candidate)
- `noAccessibleProjectsError`, `noBoundaryError`, the boundary-refusal wording `resolves outside any open Xcode project`
- `xcode_projects`, `runFanOut`, `FILE_LIST_CAP`, `LS_ENTRY_CAP`, the fan-out note strings
- `routeCall`, `annotateRoute`, the `[source:` / `[note: path-less call` strings
- `extractWindows`, `sanitizeWorkspacePath`, `workspaceCandidates`, `recoverFromTabRequired`
- `parameters: {}` EXACTLY 5× (xcode_projects, the three arg-less gated tools, xcode_list_windows)
- `labelSource: true` EXACTLY 9× (the nine labeled tools)
- `rawWindows` (the chat-M fix) at its three code sites

**Known-bad fragments that must be ABSENT (0 matches):**
- `allowedProjectRoots`, `Allowed project roots`, `assertAllowedPath`, `toRootRelative`, `rootsList`
- `route.windows.length`, `Number(value)` (the numOr slip form)
- `cachedWindows`, `timeout.finally`, `m[2].trim`
- the old filtered-empty condition `windows.length > 0 && projectDirs.length === 0`

If a known-bad fragment appears or a current marker is missing, the build is stale or a regression slipped in — STOP and diagnose before running any suite.

---

## 7. Relationship to the history

The suites above were developed and verified across the project's chat history (chats D–P), which is archived in `Archive.zip` at the repository root (the handoff chain and verification prompts). Those records contain the full verbatim transcripts and the defect archaeology behind each check. This file is the forward-looking distillation: the procedures and baselines a maintainer needs, without the chat-by-chat narrative. See `MAINTENANCE.md` §11 for the history-document map.