# xcode-readonly

Read-only access to Xcode's built-in MCP server (`xcrun mcpbridge`) for AI
assistants. The model can read, search and list files in the projects you have
open in Xcode, and search Apple's documentation. It cannot write, move or
delete files, build, run tests or execute code.

The package has two front ends over one shared core:

- an **LM Studio plugin**, configured per chat from LM Studio's sidebar;
- a **stand-alone stdio MCP server** (`xcode-readonly`), for Goose or any other
  MCP client, configured with environment variables.

Both expose the same tools with the same behavior.

## Why read-only

Xcode 26.3 exposes its agent tooling over MCP, but as one switch: a client
that can read your project can also edit it, delete files, build and run code.
Telling a model not to do that is a prompt, not a guarantee, and models do
ignore instructions.

I mostly use AI for code archaeology ("where is this handled, and why?") and
for asking how Apple intends a problem to be solved. Neither needs write
access. This wrapper makes that structural: the mutating upstream tools
(`XcodeWrite`, `XcodeUpdate`, `XcodeMakeDir`, `XcodeRM`, `XcodeMV`,
`BuildProject`, `RunAllTests`, `RunSomeTests`, `ExecuteSnippet`, …) are never
registered, so the model can neither see nor call them.

## How it works

```
LM Studio ── plugin API ──┐
                          ├── shared core ── xcrun mcpbridge ── Xcode
Goose, etc. ── stdio MCP ─┘
```

- **Open projects are the boundary.** Whatever is open in Xcode is
  accessible; nothing else is. Every path argument is canonicalized (symlinks
  resolved) and must fall inside an open project, so `..` traversal and
  symlink escapes are refused before Xcode sees the call. `xcode_projects`
  reports what is currently accessible.
- **Optional filters** narrow that set: an excluded-projects list hides
  projects even while they are open, and an allowed-projects list restricts
  access to the listed ones. Both are empty by default.
- **Explicit routing.** Xcode routes calls by window tab. The wrapper resolves
  the right tab for each path from a fresh window listing and injects it, so a
  call is never silently answered by whichever window is frontmost. Results
  are prefixed with `[source: <project> — <workspace>]`.
- **Multi-project search.** With several projects open, `xcode_glob`,
  `xcode_grep` and `xcode_ls` called without a path search every project and
  return a short per-project summary. Pass a path to search one project in
  full.
- **Capped output.** Reads are capped by line count and every result by
  character count, to protect small models' context.
- **Schema drift tolerant.** Argument names are matched against the live
  upstream schema, so if Apple renames a parameter you get an error listing
  the names your Xcode accepts instead of a silent failure.

## Requirements

- macOS with **Xcode 26.3 or later**.
- In Xcode, **Settings → Intelligence → Model Context Protocol → Allow external
  agents to use Xcode tools** turned on.
- Xcode running, with the project you want to ask about open.
- For the LM Studio plugin: a recent LM Studio with plugin support.
- For the MCP server: Node.js 18 or later.

## Install in LM Studio

Until the plugin is published to the LM Studio Hub, install it from source:

```bash
git clone https://github.com/w3woody/xcode-readonly.git
cd xcode-readonly
npm install
lms dev -i
```

`lms dev -i` builds the plugin, installs it into LM Studio and keeps
watching the source for changes; you can stop it once the plugin is installed.

Then, in a chat, open the tools menu (bottom-right of the input box), enable
**xcode-readonly**, and set any options in the sidebar. Try something like
*"Where is the networking layer in this project, and which Apple APIs does it
use? Check them with documentation_search."*

## Install as a stand-alone MCP server

Until the package is on npm, build it and install the tarball globally:

```bash
git clone https://github.com/w3woody/xcode-readonly.git
cd xcode-readonly
npm install
npm pack                                   # builds and writes lms-plugin-xcode-readonly-<version>.tgz
npm install -g ./lms-plugin-xcode-readonly-*.tgz
which xcode-readonly                       # the command to give your MCP client
```

Once published, `npm install -g lms-plugin-xcode-readonly`, or
`npx -y -p lms-plugin-xcode-readonly xcode-readonly` without installing, will
do the same.

**Don't run the server from `~/Documents`, `~/Desktop` or `~/Downloads`.**
macOS privacy protection (TCC) covers those folders, and an MCP server
launched by Goose inherits Goose's permissions, which usually don't include
them: the server can't read its own files and fails at startup. A global npm
install, the npx cache, or something like `~/.local/share` all work. (The LM
Studio plugin runs inside LM Studio and isn't affected.)

### Goose

Tested with Goose 1.63. In Goose, add a custom extension:

- **Type:** STDIO
- **Command:** the absolute path printed by `which xcode-readonly`
  (or `npx -y -p lms-plugin-xcode-readonly xcode-readonly` once published)
- **Environment variables:** any of the options below

Using the absolute path avoids depending on Goose's `PATH`.

### Other MCP clients

Any client that launches stdio servers works. In the common `mcpServers`
JSON format:

```json
{
  "mcpServers": {
    "xcode-readonly": {
      "command": "/opt/homebrew/bin/xcode-readonly",
      "env": { "XCODE_RO_ENABLE_BUILD_LOG": "1" }
    }
  }
}
```

The server writes only JSON-RPC to stdout; diagnostics go to stderr
(`XCODE_RO_DEBUG=1` adds a config dump and per-call status).

## Tools

| Tool | Upstream | Enabled |
|---|---|---|
| `xcode_read` | `XcodeRead` | always |
| `xcode_glob` | `XcodeGlob` | always |
| `xcode_grep` | `XcodeGrep` | always |
| `xcode_ls` | `XcodeLS` | always |
| `documentation_search` | `DocumentationSearch` | always (runs locally) |
| `xcode_projects` | `XcodeListWindows`, summarized | always |
| `get_build_log` | `GetBuildLog` | Build log access (reads the last log; does not build) |
| `get_test_list` | `GetTestList` | Test list access (lists tests; does not run them) |
| `list_navigator_issues` | `XcodeListNavigatorIssues` | Issue navigator access |
| `refresh_file_issues` | `XcodeRefreshCodeIssuesInFile` | Issue navigator access |
| `render_preview` | `RenderPreview` | Render Preview — **executes the view's code** |
| `xcode_list_windows` | `XcodeListWindows`, raw | Show window/tab tool (debugging) |

A tool whose option is off is not registered at all. File tools return
project-structure paths such as `MyApp/Sources/File.swift`; the model can pass
those back unchanged, or use absolute paths.

## Configuration

| LM Studio setting | Environment variable | Default |
|---|---|---|
| Max read lines | `XCODE_RO_MAX_READ_LINES` | 400 |
| Max result characters | `XCODE_RO_MAX_RESULT_CHARS` | 12000 |
| Excluded projects | `XCODE_RO_EXCLUDED_PROJECTS` | empty |
| Allowed projects | `XCODE_RO_ALLOWED_PROJECTS` | empty (all open projects) |
| Build log access | `XCODE_RO_ENABLE_BUILD_LOG` | off |
| Test list access | `XCODE_RO_ENABLE_TEST_LIST` | off |
| Issue navigator access | `XCODE_RO_ENABLE_NAVIGATOR_ISSUES` | off |
| Render Preview (executes code) | `XCODE_RO_ENABLE_RENDER_PREVIEW` | off |
| Show window/tab tool (debug) | `XCODE_RO_SHOW_WINDOW_TOOL` | off |

- Project list entries are a project's directory or its
  `.xcodeproj`/`.xcworkspace` path. In environment variables, separate entries
  with `;`. An entry that matches no open project does nothing; check with
  `xcode_projects`.
- Boolean variables accept `1`, `true`, `yes` or `on`. A number that doesn't
  parse as a positive value falls back to the default.
- In LM Studio, settings are per chat. Turning a tool on takes effect in a new
  chat, because LM Studio fixes the tool list at a chat's first message.

Both front ends also read:

| Variable | Default | |
|---|---|---|
| `XCODE_BRIDGE_XCRUN` | `/usr/bin/xcrun` | Path to `xcrun` |
| `XCODE_BRIDGE_TIMEOUT_MS` | 45000 | Per-call timeout |

## Troubleshooting

- **No windows, or bridge errors.** Xcode must be running with the project
  open, and "Allow external agents to use Xcode tools" must be on. Ask the
  model to call `xcode_projects`.
- **A project is open but not listed.** An excluded or allowed list is
  filtering it out.
- **"resolves outside any open Xcode project".** The path isn't inside an
  accessible project. Open that project in Xcode, or check your filters.
- **A search returned a per-project summary.** Expected when several projects
  are open and no path was given. Pass a project name as the path.
- **Calls time out.** Xcode is often busy indexing or showing a dialog. Raise
  `XCODE_BRIDGE_TIMEOUT_MS` if it's just slow.
- **The MCP server exits at once with `EPERM`.** It is installed under a
  TCC-protected folder; see above.

## Development

See [MAINTENANCE.md](MAINTENANCE.md) for the design and
[TESTING.md](TESTING.md) for the checks to run after a change.

## License

MIT. See [LICENSE.md](LICENSE.md).
