# Tau Tools

Tau's built-in tools, grouped by what they do. Some are optional: switch them on or off with `/tools`.

## 1. The agent loop

| Step | Tools | What it does |
| --- | --- | --- |
| Understand and plan | `AskUserQuestion`, `EnterPlanMode`, `TaskCreate`, `TaskUpdate` | Asks when something is unclear, writes a plan before changing code, and tracks multi-step work. |
| Gather context | `Tree`, `CodebaseRetrieval`, `ProjectWorkflow`, `RepoContextScout` | Shows the folder layout, finds the right files and project scripts, and reads the code before any edit. |
| Execute and delegate | `Edit`, `Bash`, `Eval`, `Browser`, `Agent`, `SendMessage` | Makes targeted changes, runs commands and Python, checks the live UI, or hands work to subagents. |
| Verify and report | `ChangeRisk`, `Browser` | Checks the change with tests, builds, script output or the rendered page, then reports what was verified. |

## 2. Code navigation and editing

| Capability | Tools | What it does |
| --- | --- | --- |
| Targeted editing | `Read`, `Write`, `Edit`, `FileDiff` | Reads, creates, diffs and edits files with exact replacements, nothing else touched. |
| Folder layout | `Tree` | Shows a folder's subfolders with their file counts and its files with their sizes, a few levels deep, and names the folders `.gitignore` hides. |
| Deep search | `Grep`, `Glob`, `CodebaseRetrieval` | Fast regex search, path matching, and search by intent across the repo. |
| Notebooks | `NotebookEdit`, notebook plugin | Edits `.ipynb` cells and runs `.nb.md` notebooks in a live kernel. |

## 3. Shell and Python kernel

| Capability | Tools | What it does |
| --- | --- | --- |
| Terminal | `Bash`, `ToolOutputRetrieve` | Runs builds, tests, linters and background servers, and reads back large outputs later. |
| Persistent Python kernel | `Eval` | Keeps Python state across steps for data analysis, cross-checks and scripted tool calls. |
| Project detection | `PackageManager`, `ProjectWorkflow`, `NativeSysInfo` | Detects the package manager, manifests, project scripts and system details. |

## 4. Version control and safety

| Capability | Tools | What it does |
| --- | --- | --- |
| Git context and history | `NativeGitSummary`, `GitHistorySearch` | Shows status, branches and recent commits, and finds how past problems were fixed. |
| Isolated worktrees | `EnterWorktree`, `ExitWorktree` | Works on a separate branch and folder so changes can be tested safely. |
| Snapshot recovery | `Snapshot` | Saves, diffs and restores the working tree from a shadow repo, apart from `.git`. |

## 5. Browser and web

| Capability | Tools | What it does |
| --- | --- | --- |
| Browser control | `Browser` | Drives a real Chromium tab: navigate, click, fill forms, upload files, read the DOM, console and network. |
| Visual and contrast audits | `Browser` (measure), `VisualDesignAudit` | Measures rendered CSS, overflow, broken images, fallback fonts and WCAG contrast. |
| Web access | `WebSearch`, `WebFetch`, `Browser` (get) | Searches public docs and releases, and pulls the content of a page. |

## 6. Memory and extensions

| Capability | Tools | What it does |
| --- | --- | --- |
| Memory across sessions | Memory | Keeps your preferences, feedback, decisions and project context for later sessions. |
| Skills and workflows | `Skill` | Runs slash workflows such as `/commit`, `/simplify`, `/frontend-design` and `/update-config`. |
| MCP | MCP servers | Connects external tools and live kernels over stdio or HTTP. |

## 7. Multi-agent work and artifacts

| Capability | Tools | What it does |
| --- | --- | --- |
| Subagents | `Agent`, `SendMessage` | Starts specialized or parallel agents and keeps talking to them with their context intact. |
| Task tracking | `TaskCreate`, `TaskList`, `TaskGet`, `TaskUpdate` | Tracks progress and dependencies across multi-stage work. |
| Artifacts | `ArtifactCanvas` | Builds standalone HTML, Markdown, JSON or text previews for mockups, reports and comparisons. |
