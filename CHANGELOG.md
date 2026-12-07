# Changelog

All notable changes to **Tau**, from the first release to the latest.
Each version lists what was fixed or added, newest first.

## v0.92.47 (2026-12-07)

- Leave inline JavaScript and CSS out of the pages WebFetch reads, so its model gets the page text instead of code, which was 48% of the converted text on 24 real pages (0211bf1c)
- WebFetch keeps each table row on one line, empty cells included, so a value no longer reads as the previous column's (0211bf1c)
- Run a Mistral tool call that names an offered tool in the wrong case, like bash for Bash, as that tool (2709001a)
- /release-notes shows Tau's own newest release from the changelog shipped with it, instead of downloading and printing all of Claude Code's (c8a7af95)
- Stop downloading Claude Code's 1.5 MB changelog at every start, and stop reading recent sessions before the first screen (c8a7af95)
- DeepSeek, GLM, Moonshot and MiniMax back off after a failed model list refresh instead of downloading it again every minute (c8a7af95)
- The Ollama Cloud picker lists the models ollama.com serves now, each with its own window, image input and thinking levels; 14 of the 15 old ones had been retired (bbdcbf40)
- Nothing is pulled from Ollama at install, update or launch (bbdcbf40)
- With an ollama.com API key saved, cloud models go straight to ollama.com, so the Ollama app need not be signed in or running; OLLAMA_CLOUD_DIRECT=0 keeps them on the app (bbdcbf40)
- Ollama Cloud models show their thinking as it streams, take images where they can, and are planned at their full window (bbdcbf40)
- Show what Ollama Cloud turns cost, at ollama.com's published rates (bbdcbf40)
- An Ollama Cloud refusal says what to do: sign in or check the key, get a paid plan, or pick a current model (bbdcbf40)
- The address saved in /provider > Ollama > Set URL now stays for later sessions and applies at once (bbdcbf40)
- The NIM picker lists NIM's live tool-calling models with new defaults; every model in the old list had been retired, so a new NIM user's first message failed (5ef2a1c5)
- NIM models get thinking levels, image input and context windows checked on NIM (5ef2a1c5)
- Count tokens on NIM turns again (5ef2a1c5)
- NIM gets the full tool set and the usual 32,000-token answer limit, so plan mode, questions and MCP tools are back; NIM_FAST_TOOLS=1 and NIM_MAX_TOKENS bring the old limits back (5ef2a1c5)
- A conversation continued in or out of an orchestrator session tells the model once that its role changed (issue #58) (e74d8c01)
- A session that is no longer an orchestrator drops late answers to old tasks instead of starting a turn with them (e74d8c01)
- During a task, a worker hands its question back to the orchestrator, so you are asked once instead of in both windows (e74d8c01)
- Price Requesty, Cline and Kilo models from their own model lists; 693 Requesty and 430 Cline models that counted as $0 now have a price (b6ee10ad)
- Price Gemini, Copilot, OpenCode, Vercel and Kilo models at their host's published rates, fixing wrong prices for Claude Opus and for Gemini 3 and 4 (b6ee10ad)
- Count Gemini's thinking in its output tokens, as Google bills it (b6ee10ad)
- Price Meta's Muse Ember at its long-context rate for prompts over 200K tokens (b6ee10ad)
- Command Code, Kilo, Requesty and AgentRouter models gain the thinking levels models.dev lists for them, and none lose one (f11c5d70)
- Add GPT-6.2 Sol and GPT-6.2 Astra to the OpenAI picker (f11c5d70)
- Send images to Copilot with the header it requires (f11c5d70)
- NIM and Cloudflare models their own lists don't describe get image input and a context window from models.dev (f11c5d70)
- Moonshot, MiniMax and GLM models keep their window and thinking switch after models.dev marks them deprecated (f11c5d70)
- MiMo and AgentRouter list the provider's own models, so new ones show up (f11c5d70)
- Add --provider to run one session on another provider without changing your saved one; it needs --model (issue #56) (a8b4eccb)
- OpenPeer can open a session on the provider and model you ask for (a8b4eccb)
- Give the plan approval test more time to start its slow MCP server on Windows (not completed) (a8b4eccb)
- Keep model-written names out of OpenPeer's window command (f19ce31c)
- Wait for the restarted MCP server in the /branch reload test (not completed) (a6bcd0b6)
- Add tau --peer to start a session that takes tasks from orchestrators (issue #57) (a21cb74e)
- Plan llama.cpp, vLLM and SGLang by the context they report, so conversations compact in time and answers fit; vLLM had refused requests from the first turn (eea7d6cd)
- A prompt too long for these servers shows the sizes and which server setting to change (eea7d6cd)
- Local thinking levels carry a token budget on llama.cpp and vLLM; TAU_LOCAL_THINKING_BUDGET sets it (eea7d6cd)
- Tell an orchestrator up front that it delegates, so it checks its sessions first (54c6d927)
- Add orchestrator sessions: tau --orchestrate finds other Tau sessions, sends them tasks and opens new ones in a terminal window (286282cf)
- Add /peers on and off so any session can take tasks; each answer goes back as soon as that task ends (286282cf)
- An orchestrator only reads and delegates: edits and commands that change things are refused there (286282cf)
- A task from an orchestrator with bypass on runs with bypass for that task only, and the footer shows which window orchestrates and which works (286282cf)
- Load the session's prompt into a local model while you type, so the first reply starts much sooner (1.1 s instead of 17.6 s on qwen3:4b); TAU_LOCAL_PRELOAD=0 turns it off (58adafaa)
- Show the thinking of Ollama models on your machine as it streams, instead of dropping it (0373c04a)
- One thinking switch for every local server: TAU_LOCAL_THINKING, or /thinking on (0373c04a)
- Fullscreen no longer crashes with "hunks is not iterable" when a tool result does not fit its call (issue #54) (005ae9d4)
- Give tool calls that arrive without an id a unique one, so an Edit is no longer paired with an earlier Read's result (005ae9d4)
- Add Gemini 4 Neon to Antigravity with Low, Medium, High and XHigh, and XHigh for Hydrogen (7fadb315)
- Report Hub release 2.35.2, which the model list needs to show Neon (7fadb315)
- Show Neon and Carbon by plan: the free plan no longer lists them, and a Pro plan no longer reads as lacking Carbon (7fadb315)
- The Ollama picker reads each local model's tools, thinking and vision from Ollama instead of guessing by name, and no longer offers embedding models (ac1bb0bf)
- Warn once when a local model spills onto the CPU, with the settings that fit more on the GPU (ac1bb0bf)
- Auto-compact on LM Studio plans for the context the model is loaded with, not the largest it supports, so long sessions compact in time (50a3a329)
- Read exact token counts from LM Studio (50a3a329)
- Size Ollama's context from what Ollama gives the model on your machine, raised when Tau's prompt does not fit; OLLAMA_NUM_CTX_MAX lets it grow (c9b11e42)
- Auto-compact on local Ollama models plans for that context instead of 200K, using Ollama's exact token counts (c9b11e42)
- Fit each local model answer to the room its context leaves; TAU_LOCAL_MAX_OUTPUT_TOKENS caps it (9437380d)
- Ollama no longer silently drops the start of a long conversation; a request that cannot fit shows both sizes and the setting to change (9437380d)
- Local models keep their own sampling settings; TAU_LOCAL_TEMPERATURE, TAU_LOCAL_TOP_P and TAU_LOCAL_TOP_K override them (9437380d)
- Load plugin agents like Claude Code 2.1.329 (2ed2ba72)
- Refuse plugin paths that climb or link outside the plugin, for agents, commands, skills and output styles (2ed2ba72)
- Add autoCompactWindow and experimental.cacheTtl to agents (2ed2ba72)
- Built-in agents that skip CLAUDE.md now skip the managed one too (2ed2ba72)
- Teammates keep a custom agent's omitClaudeMd, effort, autoCompactWindow and disallowedTools (2ed2ba72)
- Hook checks, session titles and /rename read a JSON answer wrapped in a code fence, and a refused check shows the provider's error (8c13f961)
- A Stop check too long for its model asks again with the newest part of the conversation (8c13f961)
- Leave thinking out of the history sent to Mistral models that don't reason, which Large 3 refused with a 400 (8c13f961)
- Hook requests get a session of their own, so they no longer disturb the conversation's prompt cache (8c13f961)
- Stop and SubagentStop checks on OpenRouter and Mistral get their own instructions instead of the first hook's (8c13f961)
- Prompt suggestions and memory work wait until the turn really ends, and background helpers no longer fire Stop hooks (8c13f961)
- An agent hook is sent back until it answers, and your Stop hooks no longer judge it (8c13f961)
- Send prompt-only hook checks without tools, which were most of each check (b15221a0)
- A UserPromptSubmit hook no longer leaves the Agent tool with no agent types (b15221a0)

## v0.92.46 (2026-11-19)

- A Stop or SubagentStop prompt hook that answers ok:false now hands its reason to Claude and the turn goes on, as in Claude Code, instead of ending the turn and blanking the -p result (6e714186)
- A Stop hook can answer impossible:true for a condition no more work can meet: the stop goes ahead and a notice on screen says why (6e714186)
- Add continueOnBlock to prompt hooks: a block on PreToolUse, PostToolUse and similar events hands its reason back to Claude instead of ending the turn (6e714186)
- A PreToolUse hook that denies a call and asks to stop now really ends the turn, for every hook type (6e714186)
- Read each marketplace entry on its own, so one entry this build can't use no longer fails the whole catalog; every official plugin had failed with "not found in marketplace" (ab15c8d2)
- Cache URL marketplaces exactly as published, so a file shared with Claude Code keeps all its keys (ab15c8d2)
- Follow plugin renames in a marketplace: settings, install records, secrets and data move to the new name, with one "Renamed to" notice (ab15c8d2)
- Add archive plugin sources: an HTTPS download with a SHA-256 pin and size, redirect and time limits (ab15c8d2)
- Add command plugin sources, run only after you confirm the shown command and its SHA-256; a changed command asks again (ab15c8d2)
- Add headersHelper for archive entries and URL marketplaces, run without credential-like environment variables (ab15c8d2)
- Add the disableCommandPluginSources setting; managed allowManagedHooksOnly blocks marketplace commands unless it is set to false (ab15c8d2)
- tau plugin validate accepts the official top-level keys, warns on unknown ones, and checks rename chains and archive header rules (ab15c8d2)
- Bring mod turn events (turn.start, turn.complete) and $.process.run and $.process.spawn to the 2.1.319 contract, and run .mjs and .mts mods (not completed) (5a3997e2)
- Keep nulls a tool schema accepts on the Cline lanes (2ff70af8)
- Keep one skills list when /resume switches conversations (6bd1b2f3)
- /simplify gathers uncommitted changes once instead of twice and lists deleted files without their contents (88220173)
- /simplify reads a large diff one file at a time, so review agents no longer fall back to Python when the diff is over Read's limit (88220173)
- Fix the phone page test and the compaction resume test that failed CI (not completed) (88220173)
- /simplify agents only report findings: no edits, no skills, nothing outside the project; if an agent fails, the main model reviews that angle itself (75fc376d)
- Text after /simplify is a review target only if it is a real PR, branch or file; anything else is extra focus (75fc376d)
- /simplify skips fixes that change what users or callers see, and finds every use of something before removing or renaming it (75fc376d)
- /simplify runs four review agents in parallel (reuse, simplification, efficiency, altitude), or one review pass where there is no Agent tool, such as cheap mode and subagents (3f8a2968)
- /simplify's diff command works in PowerShell, knows master as well as main, and still works in folders without git (3f8a2968)
- Add --remote-local to start the local phone listener for /remote at launch (1ff1571c)
- Remember a phone after you confirm it in the terminal; it reconnects with a challenge-response, so its key stays off the wire (1ff1571c)
- Add /remote devices to list and revoke remembered phones (1ff1571c)
- Send tool-less helper requests over HTTP on the Codex lane (d162eefe)
- After an MCP reload (a new or cleared session, a clear-context plan approval, /branch, /clone, /resume, /reload-plugins, /mode, /login) the next request waits for the servers, so it no longer goes out without their tools and misses the cache twice (febec3e6)
- /clear and a clear-context approval keep connected MCP servers; a server whose settings changed restarts and its old process is closed (febec3e6)
- A marketplace plugin with a "./" source loads from its installed copy, so its MCP servers no longer restart at the first reload (febec3e6)
- An SDK reload_plugins that replaces a startup server closes the old process instead of leaving a second copy running (febec3e6)
- Reword the system prompt sentences Antigravity refuses (aafe5342)
- Show a renamed plan's path at once when the session is idle or its turn ends (57f0546a)
- A line break right after a slash command's name ends the name, so a multiline /plan paste works (57f0546a)
- Claude Sonnet and Opus 4.6 on Antigravity now think, with an 8192-token budget; MAX_THINKING_TOKENS sets it and TAU_ANTIGRAVITY_CLAUDE_THINKING=0 turns it off (da6f3ef4)
- Send Claude's signed thinking back on later Antigravity requests, so tool steps keep their thinking and the cache (da6f3ef4)
- Skip the Claude keep-alive on Antigravity turns that think, where it failed with a 400 (da6f3ef4)
- Gemini on Antigravity keeps the reasoning of plain-text replies for later turns; TAU_GEMINI_TEXT_SIGNATURES=0 turns it off (da6f3ef4)
- Stream Gemini thought summaries by default; TAU_GEMINI_INCLUDE_THOUGHTS=0 turns them off (da6f3ef4)
- Run a tool call with no arguments as {} once the model has finished it; a reply cut off before its arguments came is still refused (728b64af)
- Stop sending the _tau_decode_status marker to the Anthropic Messages API, which rejected every later request with a 400 (728b64af)
- Add Gemini 4 Carbon and Hydrogen to Antigravity, each with Low, Medium and High (90698200)
- Report Hub release 2.31.2, so Cloud Code serves the new models instead of answering 404 (90698200)
- Judge Gemini 4 access by plan, since the quota list leaves these models out even on Pro and Ultra (90698200)
- Rename an approved plan file after the session title (issue #52), never overwriting a file and keeping its contents identical; the model is told once and the transcript shows "Plan renamed to ..." (88b8d379)
- Follow renamed plans through resume, compaction, /rewind, file history, /branch, /clone, /import and --fork-session (88b8d379)
- Lock plan writes per plan and refuse edits to a plan's old path (88b8d379)
- Permission checks and messages no longer touch the network for UNC and device paths (88b8d379)
- Reading plan state no longer creates a plan identity or metadata-only transcripts (88b8d379)
- Open the plan editor without blocking Tau or hiding its window; /plan prints paths literally (88b8d379)
- Add plan mode docs: docs/plan-mode.md and docs/plan-file-naming.md (88b8d379)
- Respect plugin manifest agent selections instead of scanning unselected agents, and accept omitClaudeMd on custom and plugin agents while preserving managed instructions and explicit caller context (75421bed)
- Load nested AGENTS.md instructions with native instruction deduplication, preserve parent context, and avoid repeated attachments across platform paths (75421bed)
- Add regression coverage for agent selection, instruction inheritance, malformed frontmatter and reloads (75421bed)
- Add GPT-6.1 Terra to the OpenAI lane with its context limits and six reasoning effort levels, including none (fe756294)
- Preserve prompt cache affinity, reasoning replay and resume behavior, with regression coverage for routing, effort settings and provider isolation (fe756294)
- Complete mod APIs, events and UI to the 2.1.319 contract and add a mod lab (mod compatibility not completed yet) (bb39c045)
- Wrap the prompt at the width its box really leaves, so typing spaces or line breaks no longer makes words jump between rows, and put a fullscreen click on the clicked character (issue #51) (557a7733)
- Choosing bypass on a permission prompt during plan mode keeps the plan open instead of ending it mid-turn (557a7733)
- Plan mode with bypass on: commands run without asking, file edits wait for the plan approval, and questions and the approval are still shown (557a7733)
- Approving a plan with "manually approve edits" or "auto-accept edits" now really turns bypass off; an empty plan's Yes keeps a bypass session in bypass mode (557a7733)
- An approval on a sub-agent's prompt changes the session's permissions instead of copying the agent's view, and only the main agent is told that plan mode ended (557a7733)
- Rename "Dangerously Skipping Permissions" to "Bypass Permissions" in the footer, prompts, /permissions and the command description; the flag and command names stay (557a7733)
- /bypass-permissions status, toggle and off follow the session's bypass switch, also in plan mode (557a7733)
- Add tests for the prompt layout and clicks, plan mode with bypass, the plan approval box and the prompt option text; requests sent to the model are unchanged (557a7733)
- Add a Local speed row per Ollama or LM Studio model in /statistics: generation rate, median first-token wait and reply count; other providers' output is unchanged (8f06d266)
- Use Ollama's own eval and prompt timings from its last chunk, so the figures match ollama run --verbose and count thinking Tau does not show (8f06d266)
- Time LM Studio streams from the first content to the end, and estimate tokens from text length when the server sends no usage (8f06d266)
- Count only chat, print-mode and sub-agent replies, skip background work, non-streaming retries and one-piece replies, and reset with the token totals (8f06d266)
- Leave every request unchanged, and add unit tests plus a fake Ollama and LM Studio server test to CI (8f06d266)
- Reuse the verified installer to recover platform-specific search binaries in a writable user cache (95ffefc3)
- Share one recovery attempt across searches while preserving cancellation and failure behavior (95ffefc3)
- Add recovery, installer, and cross-platform regression coverage to CI (95ffefc3)
- Verify image decoding during installs and updates, and recover on first image use after an OS switch (a4f21296)
- Install the exact decoder version in a separate OS, CPU, libc and Node runtime cache (a4f21296)
- Preserve shared Windows/WSL dependencies and publish verified cache generations without replacing active readers (a4f21296)
- Bound repair attempts, lock waits and child processes while keeping failures nonfatal (a4f21296)
- Share recovery across image readers and creators, add diagnostics and cross-platform regression coverage (a4f21296)
- Add GitHub alerts, task lists, footnotes, code previews and copy actions for code and tables (e0140539)
- Extend terminal Mermaid rendering with pie, XY and Gantt charts, source controls and generation guidance (e0140539)
- Enable supported fullscreen controls by default and fix image clipping, resize recovery and spinner visibility (e0140539)
- Restore slash suggestions, clear-session positioning, rewind and resume panel layouts (e0140539)
- Preserve Unicode clipboard text across platforms and bound word-diff work and diagram caches (e0140539)
- Add cross-platform rendering and CLI regressions, and fix asynchronous marketplace test cleanup on Windows (e0140539)
- Route iframe actions through per-tab CDP contexts with stale-ref and pointer safeguards; add parameterized replay preflight, sensitive-input recording exclusion and runtime-value redaction (d3de19b2)
- Wait for the event to be queued before flushing the telemetry exporter (f1d11307)
- Let pending file handles close during local plugin fixture cleanup (f1d11307)
- Decline the Bash installation prompt before waiting for the REPL in interactive compaction tests (4fca6473)
- Share startup handling across resume and session identity tests (4fca6473)
- Support manual, plugin and automatic compaction with scoped hooks and vetoes (e0504e1b)
- Preserve retained history, tool results and hook context across resume (e0504e1b)
- Protect unseen file contents across edits, replaced reads and restarts (e0504e1b)
- Stabilize cache prefixes, cancellation and fullscreen display (e0504e1b)
- Add CLI, persistence and cross-platform regression coverage (e0504e1b)

## v0.92.45 (2026-11-01)

- Add the Lucent Orng theme from opencode: its dark palette, syntax colors and an orange wordmark, on the terminal's own background (aba1f80)
- Show the footer pills and task dialogs in every theme; their text matched the background, so they looked hidden but stayed clickable (aba1f80)
- Frame each sent prompt, slash command and bash line in the theme's color, so a prompt stands out from dense output (aba1f80)
- Show pasted text as [Pasted text #N +M lines] in the transcript, queue, sticky header and rewind list; Ctrl+O and /export show it whole, and requests stay byte-identical (aba1f80)
- Show the shortcut on the fullscreen jump pill, with a readable background and a hover state; a click and ctrl+End both reach the last line (aba1f80)
- Fix fullscreen mode, where the prompt box was crushed to one row and typed text could not be seen (aba1f80)
- Keep inline images in fullscreen off the footer and the jump pill; an image that does not fully fit shows its block preview until it does (aba1f80)
- Fix a diagram covering the text above it after narrowing the window (aba1f80)
- Keep frame borders out of fullscreen text selection (aba1f80)
- Show Claude 4.6 on paid Antigravity plans and real models in Alt+P (d72e582)
- Keep a history entry readable while it is being written to the file (fbfa78b)
- Fix what the first full CI pass found (not completed) (fbfa78b)
- Give cmd.exe a long line through a variable, so any batch file starts with any number of arguments on Windows 11 build 26300 (9056309)
- Watch a cmd.exe wrapper only when the run's output goes to a pipe, so a batch file that leaves node.exe running with start does not stop it (9056309)
- Say in words when a usage limit reply has no message (9056309)
- Run every test file in CI on every OS, and fix the foreign rules tests on macOS (not completed) (9056309)
- Stop a print run when the wrapper that started it is killed, so it spends no more quota and the script does not hang (42014ce)
- Start a plain npm shim's program directly when the line is too long for cmd.exe, which hangs at 50 or more carets on Windows 11 build 26300 (42014ce)
- With no model chosen, a built-in default the provider no longer lists gives way to what it lists, a free model first, settled once per session so the cache stays (42014ce)
- Never leave a Windows console with an empty title on exit, because Node 22 can crash as it starts on such a console (42014ce)
- Fix CI, run every source unit test in it, and make tests hold under load and on every OS (not completed) (42014ce)
- A provider error now fails the run on every provider: exit code 1, is_error true, and the reason as the result (bfaf3b5)
- A provider error is no longer saved as the model's answer, so later requests do not resend it to the model (bfaf3b5)
- A failed /compact keeps the conversation instead of replacing it with the error text, and exits 1 in -p (bfaf3b5)
- A used-up plan or a cooldown of more than 5 minutes fails at once instead of retrying for minutes, on every provider (bfaf3b5)
- Retries in -p are no longer silent: one line on stderr, or an api_retry line with stream-json, and stdout stays only the answer (bfaf3b5)
- OpenAI's own retries share one allowance with the outer retries instead of multiplying them (bfaf3b5)
- An OpenAI usage limit says in words when it resets instead of showing raw JSON (bfaf3b5)
- With no model chosen, Antigravity, Kiro, Cline, Kilo, Cursor, Cloudflare, Ollama and iFlow start on their own model instead of gpt-5.4 (bfaf3b5)
- /fallback now recognizes a provider error by its flag on every provider, so a reply that only quotes an error no longer triggers it (bfaf3b5)
- A large paste reads back whole from history right after it is added (bfaf3b5)
- Fix tests that hung or failed at random, and give every CI job a 45 minute limit (not completed) (bfaf3b5)
- Save every attachment that reaches the model, so --resume and -c rebuild the history byte for byte on every provider (ba47f68)
- Judge an interrupted turn by the last real message, so a Stop hook cannot add an invented continue request on resume (ba47f68)
- Add resume tests on Anthropic and Antigravity, with CI coverage (not completed) (ba47f68)
- Upgrade the Anthropic SDK to 1.3, the Bedrock, Vertex and Foundry SDKs to 1.1, zod to 4, the MCP SDK to 1.32 and OpenTelemetry to 2.12, keeping model requests byte-identical (72ad017)
- Clear all production npm audit findings and regenerate the shrinkwrap (72ad017)
- Bundle the MCPB runtime so .mcpb plugins extract and load, and report a missing runtime as a plugin error (72ad017)
- Add the AWS, plist, yaml and OpenTelemetry exporter packages that optional features load at runtime (72ad017)
- Keep tool schema spelling stable under zod 4 so prompt caches survive the upgrade (72ad017)
- Match fetch to the undici dispatcher on Node 26 so proxies and custom CA settings keep working (72ad017)
- Warn at launch on Node versions past end of life or with the Windows exit crash, naming a supported version (72ad017)
- Skip Tau in Chrome with a warning when a build does not include it (72ad017)
- Fix the Antigravity 429 in print mode by sending the Tau identity instead of the SDK one (72ad017)
- Use the subscription login in print mode when the API key was refused in interactive mode (72ad017)
- Keep piped print mode output free of terminal codes on Windows so JSON stays parseable (72ad017)
- Add mod APIs (not completed): session.model, session.turns, session.messages, turn.abort and prompt.submit, with independent queued turns (72ad017)
- Document print mode in PRINT-MODE.md and the README, and add labs/print-mode, an end-to-end lab for tools, allowlists, permission modes and the prompt cache (72ad017)
- Add CI coverage for the new tests and a Node 26 fetch job (not completed) (72ad017)
- Keep PowerShell parser source off the command line (00fc431)
- Fix PowerShell hook preparation under redirected streams (9e52077)
- Report hook deadlines separately from cancellation (8db02a7)
- Fix filesystem identity checks across platforms (not completed) (7674169)
- Add direct MCP APIs for plugin mods (not completed): connect and call session MCP servers through mod middleware (3d00b07)
- Wait for transcript writes before test cleanup (not completed) (7aa4a32)
- Add skill prompt mods (not completed): apply skill prompt middleware across slash commands, Skill calls, forks and agent preloads (cf8a361)
- Harden hook launching: handle hook startup failures, Unicode paths and streams, stale shell lookup and cancellation (cf8a361)
- Compare resolved working directories in launcher tests (not completed) (ec17751)
- Fix CI build order and move the math summary (not completed) (63a929d)
- Add prompt and turn mod lifecycle support (not completed): prompt rewrites, refusals, context and turn usage with stable IDs, and queued submissions and responsive hooks across interruptions (903872d)

## v0.92.44 (2026-10-26)

- Document the Sub-agent model setting in the README, with its Auto, Same as main model, Custom and Global modes
- Send images to vision models from Read, attachments and paste on every provider, with OCR text or a marker for text-only models instead of base64; price and size Command Code models from its own catalog, including long-context tiers; update the Fireworks models, with Nexus Auto replacing FireRouter and thinking options from Fireworks' docs and models.dev (39a72e5)
- Add mod tool APIs (not completed): scoped tool registration, calls and permission queries with live reload, safe plugin and MCP output during reload and history replay, and subprocess trees stopped on timeout, cancellation and output limits (a100555)
- Add plugin mod runtime support (not completed): load JavaScript and TypeScript hook modules with validated imports, with mod commands, lifecycle middleware, reload and policy controls (e37ee28)
- Load ZIP and URL plugins with session cleanup, discover trusted skills-directory plugins, and add plugin scaffolding, component cost inspection and local usage tracking (a1dfb82)
- Honor marketplace aliases, owner allowlists and reserved source identities, support environment and parent-directory plugins, and keep cached links within allowed roots (594a8c1)
- Fix the provider list crashing when CI is set without an Anthropic key, so /models, the Global sub-agent picker and the /surf wizard still open (f0853f2)
- Fix the hook engine tests ending early on Node 20 and 22 (621f1b4)
- Add a Global mode to the Sub-agent model setting: sub-agents run on a model and effort from any configured provider while the main chat stays unchanged (e836aa5)
- Add a Sub-agent model setting in /config: Auto, Same as main model, or a Custom model saved per provider; running and resumed sub-agents keep their provider and model (77db900)
- Honor plugin skill frontmatter and explicit reloads, resolve compatible dependency releases, and keep skill hooks scoped without duplicate one-shot runs (9d7089b)
- Auto-select the recommended answer to questions in bypass mode, falling back to the first choice, and label automatic choices (9564d45)
- Add a /config option to ask questions in bypass mode, off by default (a598be8)
- Clear stale sub-agent names across sessions while keeping live background agents and follow-up routing (4af4284)
- Fix compact math grouping in fractions and scripted bases, and separate aligned equation columns (a986053)
- Render common LaTeX math as compact Unicode in terminal Markdown views, including incomplete streaming equations (6a600c8)
- Resume deferred tools with current hooks and permissions, bound Stop continuations, and complete hook metadata and lifecycle behavior (eaee80d)

## v0.92.43 (2026-10-19)

- Refresh the README screenshots, add the Python kernel demo, and document all 30 selectable providers, including xAI and Meta
- Resolve linked worktrees correctly through Windows short paths and cover path aliases and forged repository links in cross-platform tests (86a0d9d)
- Start new worktrees from the caller's current commit by default, including unpushed commits; add a remote-default option in /config that fetches a fresh base and preserves existing worktrees (c1a9624)
- Keep valid hooks alongside newer extensions, pass session and Stop context to hooks, and preserve rejected settings across reloads and overlapping edits (dcbb16b)
- Improve Claude Code hook and plugin compatibility, including prompt submission, expansion, model switches, tool batches and queued context (cceb8ed)
- Play animated GIF and WebP images inline on supported terminals, with an Animate images setting and respect for Reduce motion (d293205)
- Keep context usage from fluctuating when provider reports and local estimates arrive at different times (1507ea9)
- Add Meta Muse models with native Responses API support, prompt caching, reasoning-effort choices, model pricing and usage checks (488db35)
- Add xAI Grok models with native Responses API support, prompt caching, reasoning-effort choices and optional account billing checks (1540fa6)
- Give Copilot subagents separate, stable sessions while preserving the main conversation's connection affinity (3edaf66)
- Send the remaining remote providers every tool up front to avoid rewriting cached tool lists; keep on-demand tools for Ollama and LM Studio (cf8cda4)
- Update the installer to 0.1.4 and keep repeated-result detection reliable when tool output includes system reminders (2692ed8)
- Add configurable spinner verbs, show the actual skill folders in /skills, and make Esc undo image and diagram settings on the first /config visit (81947f8)
- Report browser action evidence more clearly so attempted clicks and observed page changes are not confused with completed tasks (83e3317)
- Stop agents repeatedly polling background tasks, show the latest task output, and rely on completion notifications while useful work continues (71fecb5)
- Keep edits small, tolerate blank-line drift, and report the first mismatch clearly when an edit cannot be applied (4a1bead)
- Recognize Windows short path aliases when checking approved working directories without allowing links to escape them (e7667d8)
- Preserve Bash working-directory changes through permission checks and command failures, including quoted paths and host temporary directories (d7dfca0)
- Keep the cheap-mode read regression test offline in CI (d075b2b)
- Avoid repeating unchanged file ranges, add smaller web-file outlines, improve edit errors and stale-read checks, and align read ranges across providers (1fa9380)
- Make browser actions use fresh page evidence after navigation or other page changes (2ec5052)
- Fix Antigravity Argon requests and account project caching (40759b6)

## v0.92.42 (2026-10-14)

- Add Gemini 4 Argon on Antigravity, keep older models available to saved sessions, and use Gemini 3.8 Flash Low for automatic Gemini subagents (1761101b)
- Fix Windows CI ripgrep setup with a verified upstream fallback when Chocolatey fails (521231ab)
- Honor each model's reasoning-effort choice and inherit supported settings in Auto while preserving cache keys and required reasoning history (a192169f)
- Keep OpenAI routing state scoped to each turn, add cache diagnostics, and disable prompt suggestions that compete for the conversation's connection (0ccc4202)
- Fix mocked OpenAI agent-completion tests during CI startup and wait for child output before cleanup (aa905389)
- Add GPT-6.1 Sol, recover interrupted OpenAI replies, preserve reasoning on resume, keep Eval state across folder changes, and deliver background completions during active turns (3737feaf)
- Send ChatGPT Codex requests over a persistent Responses WebSocket to improve connection affinity, with HTTP fallback and cache-usage logging (26f64bf1)
- Back up plain Python file changes from Eval for /rewind and report files that exceed the tracking limits (15b3363e)
- Keep Codex tool guidance tied to the tools actually available so models stop looking for an undeclared apply_patch tool (d02801b0)
- Update stale Agent schema and Eval prompt test expectations (7ffceb07)
- Remind models to link saved memory files from MEMORY.md, including writes and edits made through Eval (9b59c3d9)
- Run tool-discovery wording and working-directory tests in cross-platform CI (d4ec51b9)
- Keep the session root stable in the environment block so ordinary folder changes do not invalidate prompt caches (fa8b0663)
- Send GLM and MiniMax every tool up front to avoid rewriting the cached tool list during a session (5e5f0a28)
- Mention ToolSearch only when the request actually includes it, so models can use tools already available to them (2342cceb)
- Fix Gemini 3.7 routing by preserving its Low, Medium and High model IDs (e4e13c87)
- Fix the scoped subagent provider expectation in CI (a9d49aed)
- Fix Command Code cached-token reporting from streaming steps and raw provider usage (0420f0fe)
- Give subagents their own session state and keep environment blocks aligned with subagent and worktree folders (d56ac6b2)
- Refresh Mistral models, reasoning choices, context limits and cache accounting; isolate worker prompts, routing and compaction from the main session (a677b2ba)
- Fix numbered list items repeating their marker after code blocks and align continuation text and nested lists (56f703dd)
- Fix Ctrl+O freezing on deeply indented code in dark themes (89cada0b)
- Restore the extra-concise output instruction (1f1b870b)
- Shorten system, memory and tool prompts while preserving their rules and tool schemas (e41dad86)
- Improve search and output guidance to reuse evidence, batch independent calls, and start with known files or symbols (21c9c749)

## v0.92.41 (2026-10-08)

- Handle Antigravity retries smoothly with a shared retry budget and keep slow responses from being cut off prematurely (213f34c2)
- Fix copying assistant responses after resuming a session by filtering out empty synthetic text blocks (ee1a9146)
- Fix OpenAI reasoning-effort settings to ensure chosen effort levels apply correctly across requests without breaking prompt caching (77904dd8)
- Route Antigravity generations to the daily endpoint and prevent duplicate replay during retries (2c3ddca6)
- Strip inline source-map bloat from file reads by default while keeping full content accessible on demand (61bac30c)
- Fix Windows CI ripgrep installation by handling transient package manager retries (0112d9e6)
- Prevent installation and update failures caused by sharp trying to compile from source on systems with global libvips (c2060733)

## v0.92.40 (2026-10-06)

- Fix Command Code project scans that could hang and correct Luna model routing.
- Add Command Code reasoning-effort levels, context-window limits and model pricing.

## v0.92.39 (2026-10-05)

- Load skills from `.agents/skills`, the folder Codex, opencode and Cline use; when both folders have a skill with the same name, the `.claude` one wins (d7dbc04a)
- Keep large WebSearch and WebFetch results useful: show the passages that match the query instead of each page's top, and stop half an emoji from ending up in the history (6d9027ee)
- Add `/mascot`: an optional little figure above the prompt that shows what Tau is doing. It is off by default and never reaches the model (c9b07f17)
- Make headings and tables easier to read (99c08ceb)
- Fix leftover characters on screen, stray cursor movement and logo redraws, and respect `NO_COLOR` (c483c940)
- Fix browser scrolling, screenshots, form labels and frames; add point-and-click picking, shadow DOM support and request/response inspection with credentials masked (268404b9)
- Fix overlapping labels in Eval charts (1ea0c9a6)
- Add Opus 5.5 and Sonnet 5.5 on Antigravity with low/medium/high levels, show the weekly and 5-hour limits in `/usage`, and fix `/effort`, `/cost` and prompt caching there (de2e0189)
- Cut the Browser, Agent, Bash and Eval tool prompts by about 30% without losing any rule, and remove the InspectSite and WebBrowser tools, which Browser now covers (ca46fd8d)

## v0.92.38 (2026-10-01)

- Keep background language servers off by default to reduce startup memory; enable them in `/config` when needed.
- Reuse unchanged language servers during plugin refresh and stop their Windows child processes on shutdown.
- Clear diagnostic state when LSP is turned off and ignore late results from stopped servers.
- Keep file search, outlines, editing, and project checks available without LSP.

## v0.92.37 (2026-09-30)

This release records every change from the OpenRouter safety fix through the
current MCP setup work.

- Prevent OpenRouter provider failures from being mistaken for tool calls (9c27ee7f)
- Let retries continue with another provider when the pinned provider fails (66dbfbb1)
- Add a one-hour Claude cache option and repair OpenRouter free-model handling (a6cd7431)
- Let tools recover independently and read documents from local storage (984c870c)
- Ignore optional placeholder arguments when validating tool calls (ea0a1fd0)
- Put the ignored-arguments explanation first in tool results (24184487)
- Add Codex GPT-6 models, cache-safe forks and agents, and stop Kilo double tool calls (ee6e0d29)
- Honor ignore files in every project search and correct glob anchoring (19a02079)
- Show matching content lines in Codex and Antigravity searches (405c8214)
- Apply Read permissions consistently to code retrieval and repository scouting (62efbf4c)
- Report finished task exits and answer TaskStop and TaskOutput requests (fc2fa89f)
- Add Opus 5.5 and MiMo V2.6, plus OpenCode thinking and models.dev routes (0e6b51f9)
- Restore compatibility with OpenCode Zen free models (1f6b61df)
- Keep blank model replies from replacing the preceding message (cd268efb)
- Fix cancellation for foreground agent tasks (9bce5eab)
- Detect Markdown correctly after long plain-text introductions (5507a691)
- Keep OpenRouter messages in one encoding when cache markers move (36af9f6c)
- Fix Cline tool defaults and retry caching (422d20b6)
- Keep MCP updates current while preserving provider cache behavior (d32cd664)
- Pin the packaged ignore dependency for reproducible installs (260c5b2c)
- Fix generic MCP setup by removing the misleading Windows `npx` warning, preserving executable arguments, clarifying scope and verification rules, and adding cross-provider launcher coverage (c83aab78)

## v0.92.36 (2026-09-21)

MCP reliability: tool calls that failed are now reported as failures, a
cancelled or timed-out write says so instead of reading as success, and a
call that keeps failing the same way stops instead of looping.

- Stop a tool call that keeps failing with the same argument shape (4a2dc303)
- Derive the CLI name, and say how to call an unfamiliar MCP tool (f98aa4e9)
- Tell the model how MCP servers and plugins are actually installed (e2ef0580)
- Refuse an MCP_TOOL_TIMEOUT a timer cannot wait (d806385c)
- Re-check MCP arguments after hooks and permissions change them (06319b40)
- Keep tool-failure machinery out of the conversation view (26038965)
- Make MCP tool outcomes authoritative at the transport boundary (10adc06b)
- Fail an Eval bridge call whose tool returned an error (d343e492)
- Check MCP connection ownership across the whole disposal (3c9aa8e3)
- Keep the whole MCP error result, not just its first content block (11aae3b2)
- Carry tool-call decode failure outside the arguments (fe3767e1)
- Refuse a tool call whose arguments never arrived complete (263145ac)
- Dispose an MCP connection only when it is still the cached one (4a44991a)
- Give print mode the same MCP launch deadline as interactive (55e8459f)
- Make MCP readiness mean the catalog is readable (210a9b95)
- Guard MCP catalog publication by revision (20f6fcc5)
- Stop a truncated MCP listing from being cached as a complete catalog (762331db)
- Publish MCP tools as soon as they are ready (a6c3fb18)
- Never rewrite a valid MCP argument, and validate under the right dialect (bec4ad77)
- Repair MCP arguments against the server schema, on every lane (0be42ddc)
- Close a connection whose tool listing failed, and cover MCP with a fixture server (57bfb5ad)
- Stop deleting MCP tool parameters that are named like schema keywords (73560cf5)
- Validate every MCP call against the server's own schema (74061854)
- Discover MCP catalogs completely, and stop failures reading as empty ones (aeff832b)
- Wait for MCP discovery before the first request, bounded from launch (22db7bed)
- Turn on the Antigravity trajectory, keep-alive and no pacing by default (ecb3b175)
- Let an abort cancel an Antigravity Gemini stream after its headers (6bbdb80f)
- Add an opt-in Antigravity keep-alive experiment (2b899034)
- Add an opt-in Antigravity trajectory envelope experiment (fc83abc4)
- Trace Antigravity Gemini requests at the dispatch boundary (b02ed076)
- Fix prompt cache misses on agent resume and across lanes (3cec2c81)
- Fix Antigravity MCP Claude Code docs tool (a281f2d3)
- Add the changelog and link it from the README (8d44e152)

## v0.92.35 (2026-09-17)

- Stop shipping docs in the npm package (03afa3b7)
- Explain blocky inline images behind an old Windows ConPTY (90da3706)
- Keep inline images sharp after new turns, batches and resizes (47b64137)
- Fix /remote local timing out on phones under WSL 2 (cbd488f1)
- Fix the wordmark's A and E so the logo reads TAUCODE (0779c2ea)

## v0.92.34 (2026-09-14)

- Remove Antigravity from cheap mode (ab4e75c2)
- Update direct provider models (b3b615dd)
- Sync Cline models and gateway (2879d51b)
- Fix Cline catalog refetching, double-counted usage, and /models wait (7d223f49)
- Rewrite README intro and features with screenshots (2e2f5df3)

## v0.92.33 (2026-09-13)

- Use the real taskkill.exe when stopping commands on Windows (d2f90696)
- Give slow connections 2 seconds per address instead of 250 ms (d5233e68)
- Add !! to run shell commands without sending them to the model (c47a6ef2)
- Make Grep honor gitignore outside repos (03b949ca)
- Tell shell commands which Tau session and model started them (b5e57cfe)
- Draw mermaid diagrams in the terminal (a36ed98d)
- Preserve recent context during automatic compaction (d5d7ef3f)
- Improve the /files read inspection command (5536ccbb)

## v0.92.32 (2026-09-11)

- Show real context usage and each model's own context window (64b8dd96)
- Add full-canvas Tau themes (890e7564)
- Fix themed canvas rendering (4e77d6ba)
- Improve themed output and edit highlighting (2d718d25)
- Keep syntax highlighting aligned with themes (e0498601)

## v0.92.31 (2026-09-09)

- Stop shipping source maps to installs (32f890ac)
- Keep the voice startup deadline holding the event loop (68c45fcc)
- Prepare per-platform voice packages so installs stop carrying six addons (71b46b29)
- Keep platform voice pins in step with the Tau version (d8a70666)
- Never fail a Tau install because of the voice addon (b4c6faed)
- Add one command that releases Tau and its addons in order (5a23ecaf)
- Version the voice addons separately from Tau (9150ef48)
- Reject unknown options in the release script (85bd1e9d)
- Fix pinning on CRLF manifests and never publish an unverified edit (c86a4595)

## v0.92.30 (2026-09-09)

- Run voice regressions with exact paths on Windows Node 20 (5524d7bc)
- Verify the real voice installer without compiler dependencies (c1940831)
- Fix voice startup freeze and unsafe port reclaim in /login (15d1b309)

## v0.92.29 (2026-09-08)

- Add /remote: drive a session from your phone (9d5c7708)
- Fix Antigravity report quota routing (76f63b80)
- Ungate the subagent system from team mode (20d7c2a3)
- Remove /team-mode (4ab3d739)
- Retire the agent-teams gate (04e4ce34)
- Delete TeamCreate and TeamDelete tools (4ceb4cb4)
- Delete the teammate spawn path (6b0690a2)
- Name the viewed-agent module for what it does (d3f2c59a)
- Give concurrent subagents file-write ownership (4ef5f89d)
- Check file ownership before the mutating tools do any work (ccb0fe0e)
- Update README for remote control, Python kernel, and subagents (5da1db6b)
- Improve Antigravity cache accounting (ffa12280)
- Refuse to key a file claim from a relative path (e0c89664)
- Attribute Eval bridge tool calls to the cell's own agent (0eb6d472)
- Show the continuation flow in the subagents feature entry (dbcd19be)
- Register resumed agents for file-write ownership (cb3d1758)
- Claim file ownership when the write happens (8bf9db38)
- Read rule files other coding agents already wrote (4d1f6d13)
- Enhance Browser tool with eval integration (0b647933)
- Fix model context windows silently defaulting to 200K (88366fae)
- Keep unrelated voice work out of the context-window commit (0369dc66)
- Add /compact-settings with model-agnostic compaction controls (96009318)
- Fix compaction settings tick labels and a cap-induced false block (fa0f3a52)
- Show compaction progress on its own spinner row (5ea2f397)
- Report compaction progress on the cache-sharing path too (2d7d5bed)
- Show the session's initial context in the status line (34a78233)
- Fix five defects found auditing the compaction work (eaf27126)
- Contain two failure paths in the compaction feature (4b0790db)
- Support Meta Muse Spark on OpenRouter, and steer effort per model (cb6c4cd3)
- Replace legacy voice stack with native Codex push-to-talk (a6b55929)
- Make voice libc regression independent of the test host (d2595793)

## v0.92.28 (2026-09-04)

- Fix report generation across provider retries (d5436b3a)
- Add inline image rendering in the transcript (9aa17336)
- Add Eval: a persistent Python kernel that can call Tau's own tools (a4ae4c81)
- Warn when a broad search is followed by a cell that re-scans anyway (4e409543)
- Generalise the redundant-scan guard beyond the case that prompted it (4d3a811d)
- Stop leaking kernel internals into tracebacks, and open up the tool bridge (3605ada6)
- Fix Antigravity report session affinity (0b297da0)
- Prune eleven unused tools, remove rust mode, fix custom-agent model routing (2e04000b)
- Fix CI: shrinkwrap test still required the removed AFT platform packages (c6317db6)
- Show a subagent's real model, and pin Antigravity to the authenticated account (3f83f4cc)
- Cover the resolved-model registry, and stop rotation looking live (f23e9958)
- Stop reporting a cut-off turn as a broken tool call (7466dc93)
- Make Eval's contract decidable, and notice when a read-shaped tool did the computing (015c3694)
- Remove the LSP and MermaidRender tools (8b6e3cb2)
- Drop a duplicate import left by the toggle-test rename (47905413)
- Finish the prunes: stop recommending tools that no longer exist (e33f8c98)
- Delete an unreachable tool, drop a dangling import, and make ChangeRisk toggleable (e7b4cc3f)
- Add gemini 3.8 flash to antigravity (a3266cfa)
- Notice when an install skipped its own setup step (61397d3e)
- Point the registered-last test at the real import blocker (8506eeda)
- Stop requesting an npm dist-tag that was never published (675b8f57)
- Route /report around exhausted Antigravity hosts, and add Alibaba Model Studio (f51fa224)

## v0.92.27 (2026-08-28)

- price third-party models from models.dev instead of Claude rates (93f102e4)
- Show per-provider quota in the status bar without writing credentials (93f102e4)
- Never cache a failed lookup as a settled answer (93f102e4)
- Add CLAUDEX_DISABLE_MODEL_PRICING to opt out of price downloads (93f102e4)
- back off failed price-catalog refreshes instead of refetching 4MB per message (dd7902e5)
- Prefer a sibling session's price file over re-downloading it (dd7902e5)
- Treat a backwards clock as due, so refreshes cannot freeze (dd7902e5)
- Isolate throwing quota subscribers from the refresh result (dd7902e5)
- never let rate-limit harvesting throw into a live provider request (7b4b086d)
- Check the price-refresh backoff before touching disk (7b4b086d)
- show the reply header (date, time, model) outside ctrl+O via one /config setting (522de5da)
- Rename any session from /tree with ctrl+R, no resume needed (522de5da)
- Refuse a tree rename with no transcript path or on a swarm teammate (522de5da)
- Cover header modes and timestamp formatting with unit tests (522de5da)
- show OpenRouter credits remaining instead of a lifetime-spent percentage (5cb417dc)
- Refresh quota on turn completion, the moment it actually changed (5cb417dc)
- Price long-context tiers from models.dev instead of base rates only (5cb417dc)
- rank a credit balance above header rate-limit windows, so it can surface (d0ac6a4f)
- Keep a completed turn from re-fetching a settled absence (d0ac6a4f)
- name the 5h session window on Anthropic and OpenAI readings (f0d9fb8f)
- Match OpenAI's "Codex session" so its weekly cap stops outranking it (f0d9fb8f)
- show Fireworks spend in dollars on /usage instead of eighteen zeroed GPU quotas (f899c1f9)

## v0.92.26 (2026-08-26)

- Retry network fetch failures and refresh Fireworks AI models (0bc1c5f1)
- Keep tool discovery off providers with an exact prefix cache (70b843d5)

## v0.92.25 (2026-08-26)

- Fix LSP handlers lost on server restart (80191b32)
- Fix antigravity cache-break diagnostics (b91fc10b)
- Cut prefix-cache churn and dead attribution tokens (197f56b9)
- Ignore the generated install-lifecycle marker (855f9b1d)
- Fix(ui): fit the session status bar into the statusLine mechanism (b12d0536)
- Fix(ui): drop both status rows together, and teach the setup agent Windows (e43becad)
- Fix(ui): keep feature() foldable in the status row resolver (705d0b2a)
- Verify the production shrinkwrap with the npm that defines it (f2797ae6)

## v0.92.24 (2026-08-24)

- Add Xiaomi MiMo and LXD API providers (ce046d35)
- Enhance search tool (86480c8e)

## v0.92.23 (2026-08-22)

- Fix(agents): honor each agent's configured provider and model (5f127bf7)
- Feat(prompt): show context token usage in the pinned session row (40db7996)
- Add model favorites to the pickers (fec3d9f4)
- Cost optimization by 50% reduction (076bb45f)

## v0.92.22 (2026-08-14)

- Fix CI ripgrep fallback (fae32cb3)
- Fix production shrinkwrap portability (5af1daf0)
- Skip Ollama prepull in CI (5e88d29e)
- Retry Antigravity network failures (74f23426)
- Save Antigravity credentials (d81f674e)
- Follow active browser tab (c41a5e59)
- Add gemini 3.7 to antigravity (32fd62b3)
- Fix Antigravity auth requests (78624007)

## v0.92.21 (2026-08-12)

- Sharpen Rust workspace analysis (824d049c)
- Isolate marketplace refresh CI fixture (ac515ec1)
- Update docs (fad95f1d)
- Fix antigravity login (c0e623c4)

## v0.92.20 (2026-08-08)

- Add saved-output search and image descriptions for text-only models (c0b925fc)
- Read Word, Excel, and OpenDocument files (6e40709e)
- Recover from gateway payload-too-large rejections (a3ac0436)
- Paste images from the clipboard on Windows, WSL, and Linux (30af6a68)
- Route subagent aliases by provider (2a13d54a)
- Remove obsolete files (4daf2f5e)
- Add native Rustcode capabilities (8b6fe970)
- Tolerate provider Rust action fields (bdfb7179)
- Clarify Rust diagnostics input (9a546c6e)
- Default Rust semantic options (84d69eaa)
- Expand native Rustcode analysis (2bb4be07)
- Retry OpenCode network failures (2ff74105)
- Make Rust analysis host independent (6b4fdb53)
- Make Rust LSP setup self-healing (874e5099)
- Refresh marketplace before plugin updates (06bdb176)
- Make Rust LSP test newline agnostic (d59d8574)

## v0.92.18 (2026-07-27)

- Fix(release): sync shrinkwrap version (0edfe84d)
- Stop the agent from repeating a failing tool call, and verify goal completion claims (37c41810)
- Add opus 5 (10e25c56)
- Fix bash failures hiding the real stderr (31dfe85b)
- Fix image and PDF attachment handling across lanes (8a6fa598)
- Fix output loops, blind repo retrieval, and frozen write prompts (7f6d3c3f)

## v0.92.17 (2026-07-21)

- Add /goal command to loop the session until an objective check passes (7700c866)
- Add Browser tool for real Chrome/Edge automation via CDP (c6c90be9)
- Fix browser automation behavior (fe9101e6)
- Add gemini 3.6 to antigravity (e36e0ea0)

## v0.92.16 (2026-07-17)

- Fix CI: writable test lock path, LF-stable shrinkwrap check, raise Node floor to 20.19/22.12 (require esm); bump 0.92.16 + installer 0.1.3 (e4328300)

## v0.92.15 (2026-07-17)

- Fix package install: shrinkwrap-pinned deps, tau-installer with reviewed scripts, self-healing warning-free installs, cross-OS CI, docs cleanup (fbdb26f6)

## v0.92.14 (2026-07-16)

- Simplify README command overview (125b8bf2)
- Add distill, skeleton reads, corrections, coupling, and grep grouping (506a58d4)
- Improve file tools and result handling (5c1d23b3)
- Fix OpenCode Go caching and reliability (598c0db8)
- Fix fatal render-path freeze from the synchronous native highlighter and restore in-process color (64f7c6a9)
- Bound silent gateway stalls with a stream idle watchdog and stop the non-streaming fallback re-hang (da9f3873)
- Read tool: recover invisibly when pages is used on a non-PDF instead of returning a silent no-op (59b3bd63)
- Fix tool-arg _raw recovery for under-escaped Windows paths (57dd4d90)
- OpenCode Go GLM-5.2: add Default/High/Max reasoning selector and stop the usage-field 400 (04cec235)
- Add GPT-5.6 with its thinking variant (f2174e54)

## v0.92.12 (2026-07-08)

- Update README with Firecrawl tool details (ca0e6d5a)
- Update app behavior and usage tracking (9cfef2dd)
- Bundle provider, tool, and mode updates (3cdf4e3b)

## v0.92.11 (2026-06-22)

- Fix diff rendering and harden tool-input validation (259162a8)
- Make LSP default-on and first-class with capability-aware routing (2381d900)
- Gemini retire after stoping it from gemini Cli (b7327472)
- Add DEEPSEEK_BASE_URL to customize the DeepSeek endpoint (c3399e83)
- Gemini cache padding and pacing now default off and apply only to the Gemini lane (9b5fbfec)
- Plan mode now works alongside dangerously-skip-permissions instead of being overridden by it (c62ff647)

## v0.92.10 (2026-06-21)

- Updating the UI/UX design (28b9f958)
- Add visual diffs for snapshots and files (b780cdf9)
- Fix prompt wrapping and @ suggestions (601b23e2)
- Fix Bash workdir schema handling (e8c5b04f)
- Replace workdir parameter with native location-flag anchoring (7e909912)

## v0.92.9 (2026-06-19)

- Self-healing installs (5bc0db47)
- Verify dependencies, repair broken trees, clear stale launchers (5bc0db47)
- Merge master (46e5211e)
- Build tau-vscode (part 1) (e6a85b1a)
- Fix working-directory dynamics + provider/lane updates (2ea3d27e)

## v0.92.6 (2026-06-11)

- Fix linux native tools install (496853f4)
- Fix MD display (9fd2acc5)
- Revise multi-provider orchestration description (8e2d9b85)

## v0.92.4 (2026-06-07)

- Fix MD display (45666014)

## v0.92.3 (2026-06-07)

- Merge community PR (b91e31d4)
- Fix linux native tools install (d286f01a)

## v0.92.2 (2026-06-07)

- Fix kiro arn profile auth (9e0b3ac7)
- Add native Tau helpers (d8fada1d)

## v0.91.0 (2026-06-05)

- Update README DOCS (d4f0422f)
- Checkpoint before munder difflin planning (4edb530b)

## v0.9.98 (2026-06-05)

- Merge community PR (bba7f583)
- Add Command Code provider (accc94d2)

## v0.9.96 (2026-06-03)

- Improve team mode runtime infrastructure (7180f033)
- Fix antigravity model ids (6194e8c7)

## v0.9.95 (2026-06-03)

- Cline and shell fixes (fa750f08)

## v0.9.92 (2026-06-02)

- Make Bash syntax planning safer in 0.9.92 (937e8fda)

## v0.9.91 (2026-05-30)

- Make anthropic provider models use the native websearch tool (faeca19c)

## v0.9.8 (2026-05-29)

- UX/UI: responsive welcome header + refined logo/spinner motion (2fc69212)
- Keep model selection independent per session (32ef13ec)

## v0.9.6 (2026-05-28)

- Fix mismatch between model and provider on team_mode (713b98bb)

## v0.9.5 (2026-05-28)

- Fix mismatch between model and provider on team_mode (cab0e690)

## v0.9.4 (2026-05-28)

- Fix mismatch between model and provider on team_mode (570ca5c4)

## v0.9.3 (2026-05-28)

- Update README command links (433d9b87)
- Fix mismatch between model and provider on team_mode (c50d0c69)

## v0.9.2 (2026-05-27)

- Auto-detect OpenCode provider from known models (29f39ee4)
- Update README: clean up providers table (fdb20989)
- Fix README markdown rendering issue near video tag (17f5ed4e)
- Add LM Studio API server startup instructions (59993d3e)
- Add AFT code intelligence tools (00f2b80b)
- Add Bash LSP integration (4a881ad7)
- Add /team-mode for multi-provider agent orchestration (bddf885b)
- Add Kiro "Improperly formed request" diagnostic (3fa47d9a)
- Add /team-mode fallback for worker failure recovery (9f23af14)
- Tighten AFT tool usage guidance (1890f801)
- Fix AFT outline empty file-tree fallback (c0ff03e6)
- Add command-help fetcher and fix Git Bash POSIX path handling (c89dda4b)
- Add snapshot with time-travel, structured compaction overview, opt-in PTY (9610c7ef)

## v0.9.0 (2026-05-23)

- Coerce malformed tool inputs from non-frontier models & prevent bash retry loops (92d22ac4)

## v0.8.9 (2026-05-23)

- Add thinking_effort to OpenCode models + improve shell commands (2ac0dcbf)

## v0.8.8 (2026-05-23)

- Strip x-* vendor extensions from tool schemas (5b802344)
- Add OpenCode Zen provider (3acb4996)

## v0.8.7 (2026-05-22)

- Add Requesty and Vercel providers (f8c58057)

## v0.8.5 (2026-05-20)

- Improve Bash failure diagnostics. (aae7d72f)
- Adding antigravity cli support + variant 3.5 flash (f9402916)

## v0.8.4 (2026-05-19)

- Add tau git memory plugin (ee60a6c9)
- Refresh pinned memory during active sessions (5038a5c8)

## v0.8.3 (2026-05-15)

- Document Firecrawl web search (92a40e30)
- Fix deprecated install dependencies (3fac4344)
- Add fflate runtime dependency (9882e5f7)

## v0.8.1 (2026-05-15)

- Update README.md (7f7eca0e)
- Add desktop computer tool (2aee03ac)
- Add Mistral provider support and cache fixes (cda0011d)

## v0.7.9 (2026-05-09)

- Redact WhatsApp runtime identifiers (2f51d40b)
- Prevent WhatsApp reply echo loops (19e1b0d3)
- Harden WhatsApp echo suppression (9d4cda67)
- Add /pin command for persistent prompt constraints (362012d2)
- Fix /pin: hide from transcript and drop the system-reminder wrapper (139292b2)

## v0.7.8 (2026-05-09)

- /safetest command — phase 1 (787f7ffb)
- /safetest command — phase 2 (eaa17620)
- Fix Gemini cache_read display on CLI / Google-account lane (8f1cdf80)
- Add WhatsApp remote control (be0af76e)

## v0.7.7 (2026-05-08)

- Add Studio theme and modern UI palette slots (11de2baa)
- Refresh prompt frame: side bar + foot character (a6d8cc73)
- Add status row beneath prompt: cwd + MCP indicators (76cc9e4a)
- Use widely-supported glyphs for prompt foot and status indicators (647fafd2)
- Tie slash-command picker selection to primary palette (1752c821)
- Drop top border on prompt frame; vibrant primary color (99fe96bf)
- Fill prompt panel, surface model row, soften welcome chrome (731fb164)
- Replace welcome header with minimal centered layout (d0e0aaac)
- Big centered TAU logo + roomier prompt frame (bc121036)

## v0.7.6 (2026-05-07)

- Fix Moonshot prompt cache key (298ba48c)

## v0.7.5 (2026-05-07)

- Add MiniMax provider (720d28d8)

## v0.7.3 (2026-05-07)

- Clean up install dependency warnings (042e1c92)

## v0.7.2 (2026-05-07)

- Honor dangerous bypass for permission prompts (f272065a)
- Add E2B runtime dependencies (08fd1290)
- Add GLM provider support (5c44e8a6)

## v0.7.1 (2026-05-06)

- Add dangerous skip permissions mode (ffecffe7)

## v0.6.7 (2026-05-06)

- Add AgentRouter compatibility switch (414d3736)

## v0.6.6 (2026-05-06)

- Update README.md (4802e45a)
- Revive Gemini provider support (c1496b55)
- Adding vedio (b94803c5)
- Add AgentRouter as a new provider (51c0bff6)
- Make Tau feel like the true free Claude Code (f8b374bd)
- Keep the local version as the truth (7684a2a4)
- Show the free AgentRouter credit (de3839c5)

## v0.6.5 (2026-05-04)

- Make logo and user prompts render transparently (b8b8cc97)
- Voice feature build phase 1 + fixing /provider file (db6713bd)
- Complete voice mode phase 2 (ac5cf9da)
- Merge community PR (4735e990)
- Sync OpenAI models and TTS preview (17e7c3b3)
- Fix(codex): stabilize prompt cache by splitting volatile env from instructions (541524ea)
- Fix(codex): anchor frozen volatile at input[0] for stable cache prefix (7f1f238a)

## v0.6.4 (2026-05-03)

- Add /github command (phase 1) (51f49e24)
- Harden /github issue: permission gate + silent labeling (eaf1e9db)
- Refine /github wrap prompt and improve statistics cache note (eead65aa)
- Add changelog entry for /github wrap refinement and stats improvement (dd0a3088)
- Refine /github wrap wizard UX and branch handling (8aa16bbe)
- Allow /github release to inspect workflow runs (37116ad9)
- Add changelog entry for /github release run checks (908aee5e)
- Fix /github release version submit (552f6ebe)
- Ignore local detect fallback test (d572213c)
- Document /github automation commands (8be963f2)
- Some UI/UX design (cefceb32)

## v0.6.2 (2026-05-03)

- Fix Tau CI workflow and Kilo cache build (07a9d7b3)
- Update README logo (5bd4fc06)
- Center README logo (65da6031)
- Add /tree, /clone, /import for session navigation (a4484802)
- Fix garbage branch/clone/import names from slash-command launches (eaf8f411)
- Distinguish auto-named branches with last-prompt seed and HH:MM stamp (15027631)
- Add session statistics command (0ebd85a9)
- Add session report command (deeae4ed)

## v0.6.1 (2026-05-02)

- Fix Tau release metadata (b436c091)
- Fix Tau GitHub workflow (7aab4a7d)

## v0.6.0 (2026-05-02)

- Fix OpenRouter cache affinity and Copilot model list (514ce038)
- Fix Cursor tool argument normalization (5c60870a)
- Fix KiloCode tool argument normalization (e0e64f2b)
- Fix Kiro streaming cache and tool handling (908d6cc6)
- Rename to Tau: migration and release metadata (17f66974)

## v0.5.9 (2026-05-01)

- Stabilize OpenRouter cache hit and lock free-tier subagent spawn (92ca7600)
- Stabilize GitHub Copilot cache affinity (0e65f751)

## v0.5.8 (2026-05-01)

- Document '/fallback' feature in README (c318ad30)
- Fix shared context window accounting (2d7d6253)

## v0.5.7 (2026-05-01)

- Merge community PR (b3f844ad)
- Fix Claude Antigravity tool history (7d3d07f4)
- Fix Gemini AskUserQuestion input shaping (dc14a676)
- Revert "Fix Claude Antigravity tool history" (f35958c0)
- Sync local Gemini state and AskUserQuestion fix (e11c6a33)
- Updating the Readme (be2fa3b4)
- Update README.md (dbc3d4db)
- Rewrite /fallback with tight quota-only error detection (c88d14e0)

## v0.5.6 (2026-04-30)

- Add /usage command and tutorial video to README (dd234c8b)
- Replace stripped video tag with clickable thumbnail (0ca2845a)
- Add tutorial video link from README (9ab12d24)
- Add vscode phase 1 building (fee7f07b)
- Ship fallback model recovery (226de0a5)
- Route API failures through fallback (f3f7f3a2)
- Refine fallback API error signals (7ade1c04)

## v0.5.4 (2026-04-26)

- Fix Bash-backed shell tool guidance (8783aabf)
- Fix openrouter and nim model catalogs (9875d3a4)
- Update OpenRouter allowlist to curated model list and trim NIM catalog (ef7af647)
- Filter NIM models to curated catalog allowlist (663b0358)

## v0.5.3 (2026-04-26)

- Fix(deepseek): move V4 thinking toggle into the model picker (9f724951)
- Update README (7e5fc8f0)
- Design the onboarding screen (8ef6c394)

## v0.5.2 (2026-04-25)

- Restore Ollama auth and require bash setup (1565269f)
- Fix(gemini): keep google oauth lanes isolated (54b37424)
- Fix(webfetch): use active model for fetch prompts (b3013571)

## v0.5.1 (2026-04-25)

- V0.5.0 esbuild bundle — inject require + fix config-guard patch (dfc3c3e1)
- Cross-platform matrix — Linux + macOS + Windows, Node 20 & 22 (8f003e56)
- Strip thinking-block signatures on model/provider switch (44f17700)
- Scope thinking-signature stripping to Anthropic (firstParty) only (37b34f1d)

## v0.4.8 (2026-04-24)

- Add Anthropic model picker support (94df1fe1)
- Restore provider picker for login (494c17e9)
- Apply provider API keys without restart (84688dfe)
- Replay deepseek thinking for tool calls (8af0609d)
- Add provider usage command (e9c7b263)
- Clean provider usage rows (6df4e3de)
- Show connected usage providers (8bb900ca)
- Filter antigravity usage models (938c616b)

## v0.4.7 (2026-04-24)

- Fix(kilo): cache-hit parity with Kilo CLI — eliminates 2x overbilling (v0.4.7) (b7ebad55)

## v0.8.1a (2026-04-24, early numbering)

- Add GPT-5.5 OpenAI model support (e5fb491e)

## v0.4.5 (2026-04-24)

- Feat(kilo): native Kilo Code lane with subscription-aware catalog (ae178e74)

## v0.4.4 (2026-04-23)

- Feat(cursor): harden native auth, models, and tool streaming (15126393)
- Fix(cursor): preserve tool results across follow-up turns (f3472134)
- Fix(cursor): use native auto model wiring and errors (47d83ee2)
- Fix(cursor): fix tool call InputValidationError — protobuf arg extraction and schema adaptation (bc44ae47)
- Sanitize Cursor tool IDs for provider switching (a6caff62)
- Add native Cline lane and curated model badges (a4e14575)

## v0.4.3 (2026-04-22)

- Feat(kiro): wire chat via dedicated kiro lane (v0.4.2) (10630174)
- Feat(kiro): tighten native provider routing and payload control (e57b9117)
- Sync local workspace state (6efb1e13)
- Delete prompt.txt (f527db74)
- Feat(copilot): tighten provider catalog and free-tier gating (v0.4.3) (9ab58edb)

## v0.4.1 (2026-04-21)

- Feat(copilot): wire chat via openai-compat lane (v0.4.1) (1673ed20)

## v0.4.0 (2026-04-21)

- Feat(antigravity): add Claude Sonnet 4.6 + Opus 4.6 thinking (Phase 3) (9cf7976e)
- Fix(antigravity): preserve tool_use.id when routing Claude through Antigravity (3dde2289)
- Fix(gemini): preserve server functionCall.id in streaming response parser (e23cdd3b)
- Fix(gemini): propagate tool_use.id through lane history converter (4c78da9e)
- Feat(providers): 6 OAuth providers — Cline/iFlow/KiloCode + stubs (v0.4.0) (799dd2a4)

## v0.3.0b (2026-04-20, early numbering)

- Fix(ollama): drop dead cloud IDs, auto-pull the rest on install (1f81603c)
- Fix(repl): unfreeze CLI on first launch and after Esc cancel (a41af970)
- Feat(providers): split Antigravity into its own provider row (v0.3.0) (b0558d2e)

## v0.2.7 (2026-04-19)

- Fix(providers): snapshot active provider per session (0e72f4d9)

## v0.2.6 (2026-04-19)

- Fix(cache): propagate OpenAI prompt-cache hits end-to-end (5b48e3c2)
- Fix(cache): keep store:false on Responses API (b88b24f0)
- Fix(cache): split OpenAI total input_tokens into fresh vs cached (d46f8c1c)
- Fix(cache): send session_id + originator HTTP headers on codex lane (6efcbde0)
- Fix(gemini): self-heal auth/quota/signatures + correct pro thinking level (adb5c75e)
- Fix(providers): hide Groq from CLI — TPM cap too tight for tool-heavy use (952383e6)

## v0.2.5 (2026-04-17)

- Fix(gemini): safety filters OFF, proper thinking budgets, and model-tuned generation config (f1273e9b)
- Fix(gemini): dynamic config instead of hardcoded — derives from model name, all overridable (5a9f7abd)
- Fix(gemini): cut thinking budgets for speed — pro 8K, flash 2K, cap at 16K (a0f50d17)
- Fix(gemini): dynamic thinking + system split + stale project recovery (f0325e00)
- Feat(lanes): native lane architecture — every model runs in its own ecosystem (7723b395)
- Fix(gemini): strip unknown tool params, auto-retry 429, smart rate limits (885beab9)
- Fix(gemini): slash token usage 80% — tiered optimization for flash/lite (7db41266)
- Fix(gemini): report real input_tokens, cap 3P retry waterfall (2818bce7)
- Fix(routing): auto-correct provider for misrouted models, add all Antigravity models (c27958c5)
- Fix(gemini): don't retry on quota exhaustion, clear error messages (5bc516d0)
- Faster Gemini, each model now runs in its home environment (5295d90c)
- Fix(tools): preserve MCP tool args through Zod validation (aad01892)
- Fix(logout): clear all Gemini OAuth variants + Antigravity account store (be6be547)
- Fix(gemini): remove unsupported Antigravity models, fix dual-token configure() wipe (1c826f25)

## v0.1.9 (2026-04-13)

- Fix(providers): Groq and NIM tool calling now works correctly (405416a7)
- Google Gemini now works like a native provider — full tool support, smart caching, accurate cost tracking (d92d0205)

## v0.1.7 (2026-04-12)

- Fix(auth): remove scope from token exchange so API key gets full permissions (093e42fb)
- OpenRouter full tool support, prompt caching, and stream cancel fix (777dbaf9)

## v0.1.6 (2026-04-12)

- OpenAI Codex models now work — switched to the Responses API (95f78d51)

## v0.1.5 (2026-04-12)

- OpenAI Codex models with reasoning levels — browse, pick, and think (19b65df6)

## v0.1.4 (2026-04-12)

- Gemini API key login works, settings tool no longer crashes (e7f4e54f)

## v0.1.3 (2026-04-12)

- Sign in once for flash, once for pro — use all 6 Gemini models at the same time (32262f84)
- Login shows 3 Gemini options, provider only shows status, 6 models only, cleaner success page (4347b292)
- Fix cli models: separate onboarding per executor, proper headers, api/oauth mutex (ffe4eb05)
- Gemini tool calls now work — use agents, MCP servers, plugins, and plan mode with all Gemini models (73a85545)

## v0.1.1 (2026-04-12)

- Surf mode auto-picks the right model for what you're doing (d2e27a1a)

## v0.1.0 (2026-04-11)

- Fix(groq): ultra-aggressive token optimization for 6K TPM limit (7c8e10dc)
- Fix(login): skip OAuth for OpenAI/Gemini when client IDs not configured (d9c111c7)
- Feat(oauth): automatic OAuth login for OpenAI and Google Gemini (54439ec1)
- Fix(oauth): fix redirect, auth priority, and Gemini scopes (f32f8c89)
- Easier sign-in, rainbow look, snappier local replies (d61a57d5)

## v0.9.0 (2026-04-11)

- Fix provider compatibility bugs, add /thinking command (cbdbe22d)

## v0.7.0 (2026-04-10)

- Replace Windows process streams for proper TTY support (8335f5c6)
- Add startup screen with gradient logo before Ink loads (a5f27c88)

## v0.5.0 (2026-04-05)

- Fix interactive TUI not launching on Windows (CMD, PowerShell, WSL) (93d6a4c6)

## v0.3.2 (2026-04-04)

- Eliminate deprecated node-domexception, upgrade Anthropic SDK (560c4d15)

## v0.3.1 (2026-04-04)

- Fix diff vulnerability (GHSA-73rr-hh4g-fpgx), pin react 18.x (52eea964)

## v0.3.0 (2026-04-04)

- Fix CLI launch failure, OS portability, add VS Code extension (2a34aa18)

## v0.2.0 (2026-04-04)

- Initial release: Claudex, a multi-provider AI coding CLI (ecd7165f)
