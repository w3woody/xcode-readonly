# xcode-readonly

Read-only, toggle-gated access to Xcode's built-in MCP bridge (`xcrun mcpbridge`)
for LM Studio, built for code archaeology and documentation review with local
models. The model gets file search/read and Apple-docs search over your open
Xcode projects — nothing that can modify your project or execute arbitrary
code.

The same package also doubles as a stand-alone **stdio MCP server** for Goose
and other MCP clients — one curated core, two entry points. See
[Stand-alone MCP server](#stand-alone-mcp-server-goose-and-other-stdio-mcp-clients)
below.

I built this because I had a desire to use the full agentic surface that Xcode
provides. Sadly setting up access can be a pain. Worse, my primary uses
for AI are as an assistant for code archaeology, and for recommending canonical
ways to solve problems--but without changing the existing code. Unfortunately
the agentic environment makes it impossible to prevent an LLM from 'escaping'
its instructions--sometimes with disasterous results.

So this tool provides the same enviornment an agentic LLM running within Xcode
would receive--but where writes and modifications are *structurally* prevented:
tools permitting an LLM to write, modify, compile or execute code are explicitly
not exposed.

Built using Qwen 4 (35b-a3b).

```
LM Studio chat
   │  in-process plugin API (@lmstudio/sdk)
   ▼
xcode-readonly plugin        ← settings sidebar: per-chat toggles
   │  open-projects boundary · path scoping · result truncation
   │  source labeling · tabIdentifier auto-injection
   │  argument mapping resolved against the live upstream schema
   ▼  MCP over stdio (one persistent session, lazy-spawned)
/usr/bin/xcrun mcpbridge
   ▼
Xcode (project must be open; external-agent access enabled)
```

## What it does

- **Read-only Xcode tools**: file read, glob, grep, and directory listing,
  plus Apple documentation search, and — each behind an optional settings
  toggle — build log, test list, issue navigator, and SwiftUI preview
  rendering.
- **Open projects are the access boundary.** The set of Xcode projects
  currently open defines what the model can reach; there is no separate roots
  configuration. Call `xcode_projects` to see what is open. Opening the same
  project in two Xcode windows counts as one project.
- **Labeled results.** Every Xcode tool result is labeled with its source
  project (`[source: …]`). This makes it easier for smaller models to follow
  along.
- **Path-less searches fan out.** A path-less `xcode_glob`, `xcode_grep`, or
  `xcode_ls` call with several projects open searches every open project and
  returns a compact per-project summary (match counts + file names, or
  directory entries) under a `[note: …]` line. Pass a path (e.g. a project
  name) to search or list one project in full. This makes it easier for
  local models to search across all open projects and understand the context
  of the search results.
- **Optional per-session project filters.** An *Excluded projects* deny list
  makes listed projects invisible to the model even while open in Xcode, and
  an optional *Allowed projects* allowlist narrows access to the listed open
  projects only. Both default to empty (every open project accessible).
  `xcode_projects` always reports the effective boundary.
- **Truncated output.** All results are capped (line cap for reads, global
  character cap) to keep context use under control.

## Safety model

- **Enforced by omission.** Write/execute tools (`XcodeWrite`, `XcodeUpdate`,
  `XcodeMakeDir`, `XcodeRM`, `XcodeMV`, `ExecuteSnippet`, `BuildProject`,
  `RunAllTests`, `RunSomeTests`) are never registered as LM Studio tools —
  they cannot be seen or called. Tools for disabled features are likewise
  never added to the tool list.
- **Path scoping.** Every path-bearing argument is canonicalized (realpath —
  symlinks resolved) and prefix-checked against the directories of the open
  Xcode projects. `..` traversal and symlink escapes are refused, and calls
  are refused when no project is open.
- **Deterministic routing.** An explicitly-supplied path is matched against
  open windows' workspaces and refused (before Xcode is called) when it lies
  inside no open project; `tabIdentifier` is resolved from a fresh window
  listing and injected automatically.
- **Schema-adaptive.** Argument names are resolved against the live upstream
  tool schema, so parameter renames in new Xcode releases surface as errors
  that list the parameter names your installed Xcode actually accepts.

## Requirements

- macOS with **Xcode 26.3+** installed
- Xcode **running with your project open** before you prompt the model
- Xcode **Settings → Intelligence → Model Context Protocol → "Allow external
  agents to use Xcode tools"** enabled
- A recent LM Studio with plugin support; Node.js is bundled with LM Studio

## Installation

```bash
cd xcode-readonly   # your local clone of this repository
npm install
lms dev -i          # build + install into LM Studio; hot-reloads on code changes
```

Then in LM Studio:

1. In any chat, click the **tools button** (bottom-right of the chat input)
   and enable **xcode-readonly**.
2. Open your project in Xcode — open projects are the accessible boundary.
3. Flip on any optional tools you want (build log, test list, …).
4. Ask something like: *"Where is the network layer defined in this project,
   and which Apple APIs does it use? Verify the APIs with documentation_search."*

## Stand-alone MCP server (Goose and other stdio MCP clients)

The same package runs as a stand-alone **stdio MCP server** — one package,
two entry points over a shared, client-agnostic core (`src/core/`). The tool
surface is byte-identical to the LM Studio plugin: the same curated
read-only allowlist (mutating upstream tools are never registered —
enforcement by omission), the same path scoping, routing, fan-out, source
labels, truncation, and error wording. Configuration comes from environment
variables instead of the sidebar (table below).

```
LM Studio chat        ── @lmstudio/sdk ──┐
                                         ├── src/core (shared) ── xcrun mcpbridge ── Xcode
Goose / any MCP client ── stdio (bin) ───┘
```

### Requirements

- macOS with **Xcode 26.3+**, your project **open** in Xcode, and
  **Xcode Settings → Intelligence → Model Context Protocol → "Allow external
  agents to use Xcode tools"** enabled — the same prerequisites as the plugin
  path.
- **Node.js** (for `npx` / `node`).
- **Goose ≥ 1.63** — Goose ≥ 1.63 opens sessions with a `server/discover`
  probe; this server answers it with the standard JSON-RPC `-32601` error
  (no handler registered), which is exactly what makes Goose fall back to the
  classic `initialize` handshake. *Minimum tested Goose version: **1.63.0**
  (Phase 5 live verification, 2026-12-13).*

### Install / run

Two distribution routes; both register the server in Goose the same way (UI,
below).

**Route 1 — npm (the intended distribution for stand-alone MCP users).** The
package ships a pre-built `dist/` and only the two production dependencies
(`@modelcontextprotocol/sdk`, `zod`), so consumers need neither the LM Studio
SDK nor a TypeScript toolchain. *Status: not yet published — the name
`lms-plugin-xcode-readonly` is confirmed available on npm; publication is a
maintainer step.* Once published, install it through Node's distribution
system:

```bash
# global install → the `xcode-readonly` bin lands on your PATH
npm install -g lms-plugin-xcode-readonly

# …or run it ad-hoc via npx (the npx cache is TCC-safe):
npx -y -p lms-plugin-xcode-readonly xcode-readonly
```

**Route 2 — local tarball deploy (works today, pre-publication; the form used
throughout Phase 5 verification; TCC-safe by construction):**

```bash
cd xcode-readonly                     # your local clone of this repository
npm run build && npm pack             # → lms-plugin-xcode-readonly-1.0.0.tgz
mkdir -p ~/.local/share/xcode-readonly-mcp
cd ~/.local/share/xcode-readonly-mcp
npm install /path/to/your/clone/xcode-readonly/lms-plugin-xcode-readonly-1.0.0.tgz
```

**Registering the server in Goose — use the Goose UI (the verified method).**
Add a stdio extension pointing at the server binary:

- **Type:** `stdio`
- **Command / Arguments:**
  - Route 2 (local tarball): command `node`, arguments = the absolute path to
    `~/.local/share/xcode-readonly-mcp/node_modules/lms-plugin-xcode-readonly/dist/mcp/bin.js`
  - Route 1 (npm global): command `xcode-readonly`, no arguments
  - Route 1 (npx): command `npx`, arguments `-y -p lms-plugin-xcode-readonly xcode-readonly`

Confirmed working with **Goose 1.63.0** — the extension connects and lists the
six core tools.

> **CLI caveat:** an earlier revision of this README suggested
> `goose mcp add xcode-readonly -- node <bin>`. That CLI syntax did **not**
> work with Goose 1.63.0; registration was done through the UI instead. If you
> prefer the CLI, check `goose mcp --help` for your installed version's syntax
> first.

### TCC placement (macOS)

macOS TCC protects `~/Documents`, `~/Desktop`, and `~/Downloads`. A Goose
spawned MCP server **inherits Goose's TCC permissions** — without a grant,
the child gets `EPERM` on protected paths (it cannot even read its own
script). Deploy the server **outside TCC-protected folders**: the npm/npx
cache and `~/.local/share` are safe. (The LM Studio plugin path is unaffected
— it runs inside LM Studio, which has its own grants.)

### Configuration (env vars)

The MCP server reads the same knobs as the sidebar, as environment variables.
All optional; defaults mirror the plugin defaults exactly — including the
all-off toggle defaults (a disabled feature's tools are never registered):

| Env var | Equivalent setting | Default |
|---|---|---|
| `XCODE_RO_MAX_READ_LINES` | Max read lines | `400` |
| `XCODE_RO_MAX_RESULT_CHARS` | Max result characters | `12000` |
| `XCODE_RO_EXCLUDED_PROJECTS` | Excluded projects (`;`-separated) | empty |
| `XCODE_RO_ALLOWED_PROJECTS` | Allowed projects (`;`-separated) | empty |
| `XCODE_RO_ENABLE_BUILD_LOG` | Build log access (`1`/`true`/`yes`/`on`) | off |
| `XCODE_RO_ENABLE_TEST_LIST` | Test list access | off |
| `XCODE_RO_ENABLE_NAVIGATOR_ISSUES` | Issue navigator access | off |
| `XCODE_RO_ENABLE_RENDER_PREVIEW` | Render Preview (executes code) | off |
| `XCODE_RO_SHOW_WINDOW_TOOL` | Show window/tab tool (debug) | off |
| `XCODE_RO_DEBUG` | runner status + config dump → stderr | off |

Numbers go through the same validation as the plugin (unparsable or
non-positive → default, silently). A `;` inside a project path is
unsupported. The plugin-path bridge variables also apply to this server:
`XCODE_BRIDGE_XCRUN`, `XCODE_BRIDGE_TIMEOUT_MS` (see above).

### Parity notes

- Tool errors are ordinary text content (no MCP `isError`) — exact plugin
  parity; the runner returns `Error: …` strings and never throws.
- Truncation markers use the plugin's verbatim wording ("raise 'Max read
  lines' in the plugin settings…") — deliberate; not branched per client.
- `stdout` carries JSON-RPC only; all diagnostics go to stderr.

## Config (sidebar) reference

| Field | Type | Default | Notes |
|---|---|---|---|
| Max read lines | numeric (slider) | 400 | Line cap for `xcode_read`. |
| Max result characters | numeric (slider) | 12000 | Hard cap on any single result. |
| Excluded projects (per session) | string list | empty | Per-chat deny list — excluded projects are invisible to the model, even when open in Xcode. |
| Allowed projects (optional allowlist) | string list | empty | When non-empty, only these open projects are accessible. Empty = every open project. |
| Build log access | boolean | off | Exposes `get_build_log` (doesn't build). |
| Test list access | boolean | off | Exposes `get_test_list` (doesn't run them). |
| Issue navigator access | boolean | off | Exposes `list_navigator_issues` + `refresh_file_issues`. |
| Render Preview (executes code) | boolean | off | Exposes `render_preview`. **Executes view code.** |
| Show window/tab tool (debug) | boolean | off | Exposes `xcode_list_windows` (raw capture). Normally unnecessary. |

Config is **per-chat** (different chats can have different toggles) and is
read when the tools provider is built — expect a toggle change to apply on
the next chat/generation, not necessarily mid-conversation.

Environment variables (not sidebar):

| Var | Default | Purpose |
|---|---|---|
| `XCODE_BRIDGE_XCRUN` | `/usr/bin/xcrun` | xcrun location (use absolute path; app launches may not inherit your shell PATH). |
| `XCODE_BRIDGE_TIMEOUT_MS` | `45000` | Per-call timeout. |

## Tool reference

| Model-facing tool | Upstream bridge tool | Gated by |
|---|---|---|
| `xcode_read` | `XcodeRead` | always (line-capped) |
| `xcode_glob` | `XcodeGlob` | always |
| `xcode_grep` | `XcodeGrep` | always |
| `xcode_ls` | `XcodeLS` | always |
| `documentation_search` | `DocumentationSearch` | always (runs locally) |
| `xcode_projects` | `XcodeListWindows` (plugin-formatted) | always — the boundary report |
| `get_build_log` | `GetBuildLog` | Build log access |
| `get_test_list` | `GetTestList` | Test list access |
| `list_navigator_issues` | `XcodeListNavigatorIssues` | Issue navigator access |
| `refresh_file_issues` | `XcodeRefreshCodeIssuesInFile` | Issue navigator access |
| `render_preview` | `RenderPreview` | Render Preview (executes code) |
| `xcode_list_windows` | `XcodeListWindows` | debug toggle only (raw, unlabeled) |

`tabIdentifier` is **never** exposed to the model: the plugin resolves the
addressed window from a fresh `XcodeListWindows` listing and injects it
automatically. Results use "project structure" paths (e.g.
`ProjectName/Sources/File.swift`); pass those back verbatim — the plugin
resolves them against the open projects. Absolute paths work too.

With one effective project — or an explicit path — a search or listing call
takes the usual single scoped path (label + result, no per-project summary).

## Troubleshooting

- **"xcrun not found"** → Xcode/CLT not installed at that path, or set
  `XCODE_BRIDGE_XCRUN`.
- **Bridge errors / no windows** → Xcode must be running **with the project
  open** before prompting; check the "Allow external agents to use Xcode
  tools" setting. Use `xcode_projects` to see what the plugin sees.
- **A project is open but missing from `xcode_projects`** → a per-session
  filter is narrowing the boundary: check the Excluded/Allowed lists in the
  plugin settings.
- **A path-less search returned a per-project summary** → expected with
  several projects open: `xcode_glob` / `xcode_grep` / `xcode_ls` fan out
  across every open project. Pass a path (e.g. a project name) to search or
  list one project in full.
- **No tools appear in chat** → plugin not enabled via the tools button. If
  even the six always-on tools are missing, the plugin failed to load; watch
  `lms dev` output.
- **"resolves outside any open Xcode project"** → the path is not inside any
  project currently open in Xcode (or inside one your session filters
  exclude). Open that project in Xcode and retry, or use a path under one of
  the accessible projects.
- **Everything times out** → Xcode stuck on a modal/indexing; raise
  `XCODE_BRIDGE_TIMEOUT_MS`.

## License

MIT. Upstream tool inventory from Apple's `xcrun mcpbridge` (Xcode 26.3+).