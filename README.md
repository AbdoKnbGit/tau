<p align="center">
  <img src="docs/tau-logo.png" alt="Tau logo" width="120">
</p>

# Tau - Your Adaptive Coding Agent

[![npm version](https://img.shields.io/npm/v/%40abdoknbgit%2Ftau.svg)](https://www.npmjs.com/package/@abdoknbgit/tau)
[![npm downloads](https://img.shields.io/npm/dt/%40abdoknbgit%2Ftau.svg)](https://www.npmjs.com/package/@abdoknbgit/tau)
[![License](https://img.shields.io/npm/l/%40abdoknbgit%2Ftau.svg)](https://www.npmjs.com/package/@abdoknbgit/tau)

---

## What is Tau?

Tau is an adaptive coding harness that is simple to use. It costs less to run, gives you higher quality output, and lets you follow what the agent is doing with better monitoring and visuals. You don't have to go hunting for tools and plugins, because Tau brings the ecosystem to you: prebuilt integrations that cover most of your use cases, ready from the first run. Getting started is plug and play. Install it, type `/login`, pick a provider, and start working. Tau has native adapters for 30 providers, so it talks to each provider API directly with no proxy in between. The full list is in [PROVIDERS.md](PROVIDERS.md).

---

## Install

```bash
npx -y @abdoknbgit/tau-installer@latest
```

**Requirements:** Node.js 24 LTS is recommended (20.19+ and 22.12+ also run Tau, and on Windows use 24.20+ or 26.7+; Tau warns you if your version has a known problem or no longer gets security updates), Git, Bash, `gh` for GitHub automation, and Go 1.25.8+ to build the optional native Tau helpers from source.

---

## Launch

```bash
tau
```

Launch with skip permission mode:

```bash
tau --dangerously-skip-permissions
```

---

## Update

```bash
tau update
```

See what changed in each version in **[CHANGELOG.md](CHANGELOG.md)**.

## Commands

**`/models`** - Browse available models and switch the active model.

**`/tools`** - Toggle the optional tools available in normal mode.

**`/mode cheap`** - Use a compact, cache-stable core with bounded tool output. **`/mode normal`** - Use your configured tools.

See the full command list and usage notes in **[COMMANDS.md](COMMANDS.md)**.

---

## Supported Providers

30 providers with native adapters. See the full list and per-provider notes in **[PROVIDERS.md](PROVIDERS.md)**.

**Anthropic** runs on an API key, with Claude Opus 5.6 and Sonnet 5.6 in the list. **Together AI** is the newest addition: 21 models that call tools, from Kimi K3.1 Pro to DeepSeek V4.1 Flash, on one key.

---

## Features

### Multi-provider, natively

30 providers with native adapters. Not a routing layer, not a translation proxy. Each provider speaks its own API through its own adapter. Full streaming, rate-limit handling, and automatic tool-schema sanitization per provider.

### The full agent loop

Everything a full agent loop needs is built in: tools, skills, subagents, MCP servers, LSP and hooks. It all works the same way with every provider. Tau plans, gathers context, runs its tools, checks the result and loops back to fix what failed before it reports.

See every tool, grouped by what it does, in **[TOOLS.md](TOOLS.md)**.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-in-60-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-in-60-seconds.webp" alt="Tau in 60 seconds: it plans, builds, tests and reviews an app in the terminal" width="100%">
  </picture>
</p>

### Orchestrate other sessions

Start one session with `tau --orchestrate` and it hands the real work to other Tau sessions on your machine: each works in its own folder, with its own provider and model, in a window you can watch.
Start a session with `tau --peer`, or run `/peers on` in one, to let it take tasks, or let the orchestrator open one, on the provider and model you ask for (`tau --provider <id> --model <id>` runs one session on another provider without changing your saved one); answers come back by themselves, and the footer shows which window orchestrates and which works.
The orchestrator only reads and delegates, a worker follows the orchestrator's bypass for that task only, and no prompt cache is broken. [How it works](docs/orchestrator.md).

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-orchestrates-in-34-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-orchestrates-in-34-seconds.webp" alt="One Tau session hands out the work to three others, each on its own model; together they build a live globe of 17,004 satellites" width="100%">
  </picture>
</p>

### Tau renders every terminal output (LaTeX, inline images, Mermaid)

Replies are drawn in the terminal instead of left as raw text, with every provider:

- **Mermaid diagrams**: flowcharts, sequence, state, class (UML) and ER diagrams, bar and line charts, proportions and Gantt schedules. Each one has **Show source**, **Copy diagram source** and **Copy diagram art**. To show Mermaid as plain code, turn off **Draw diagrams** in `/config`.
- **Code**: syntax highlighting and line numbers, with **Copy code** to copy the original code.
- **Tables**: bordered tables with **Copy table Markdown** and **Copy safe TSV**, which keeps formula-like cells as text.
- **LaTeX**: inline and display math becomes compact Unicode, so `$E=mc^2$` shows as `E=mc²`, with no TeX install. Copying keeps the original LaTeX; code and tool output stay literal.
- **Inline images**: images Tau reads are shown as pixels in terminals with an image protocol. The image decoder is checked on install and recovered on its own if it is missing.

When something cannot be drawn, Tau says why and keeps the source. When a reply runs past the screen, **Jump to bottom** or **Ctrl+End** brings you back to the latest output.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-draws-in-42-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-draws-in-42-seconds.webp" alt="Tau explains a picture of a black hole in the terminal: the picture itself, a page of LaTeX, nine kinds of diagrams and charts, code and a table; then the code, the table and a diagram are copied out with their format intact" width="100%">
  </picture>
</p>

### Optimized tools

We put work into every tool so it does its job as well as possible. Search is a good example. Most agents give the model a basic search tool. Tau uses the latest ripgrep with signal fetch and native indexing, so queries are fast, the results are better, and large outputs are saved so the agent can come back to them without searching again. It also respects `.gitignore` in folders that are not git repos yet, so `node_modules` and build output stay out of your results.

Reading files got the same treatment. Tau reads by signal and starts from a skeleton of the file, so when it needs one function in an 800-line file, it reads those 50 lines instead of the whole file. The Bash tool follows best practices by default, and commands go through a security classifier built on a Go shell parser. All of this keeps noise out of the context window and cuts down on turns wasted by commands that fail.

### Snapshots and time travel

Tau keeps snapshots of your working tree in a shadow git repo, separate from your project `.git`, so your branches and history are never touched. The agent can save, list, diff and restore them, which gives you real time travel: go back to how your files looked an hour ago, then return to where you were. You can also try two approaches to the same problem, snapshot each one, and keep the one you like better. And if the agent breaks something or a session crashes halfway through a task, your last good state is still there, one restore away. Files over 2 MB are skipped so the store stays small, and old snapshots are cleaned up every week.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-time-travels-in-63-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-time-travels-in-63-seconds.webp" alt="Tau takes a paper world through the four seasons and saves each one as a snapshot, runs the whole year back to spring, tries two ideas and keeps one, brings everything back after a crash with one restore, and takes back a single message with /rewind" width="100%">
  </picture>
</p>

**`/rewind`** goes back within the session itself, one message at a time. Type `/rewind` (or `/checkpoint`), or press Esc twice on an empty prompt while Tau is idle, then pick the message to go back to:

- **Restore code and conversation**: files and chat both return to the point just before that message.
- **Restore conversation**: the chat goes back and your message returns to the prompt, ready to edit and send again. Files stay as they are.
- **Restore code**: files go back and the chat stays.
- **Summarize from here**: that message and everything after it become a summary, while the earlier messages stay word for word. You can add a note on what the summary should keep.

Tau backs up each file before its edit tools change it, so the code options appear whenever Tau changed files after that message, and restoring puts those files back as they were. Changes made through shell commands are not tracked by `/rewind`; a snapshot covers the whole working tree, whatever changed it.

### Conversation navigator

Ctrl+O opens what happened for your last message, one line per step: your message, the thinking, each answer, each tool call, and every edit with the lines it added and removed (`+12 −3`). Press Enter, or click, to open a step in full. An edit opens as a diff that scrolls with the arrows, PgUp/PgDn, `g`/`G`, the mouse wheel, and `n`/`p` between changes, however long it is. Esc goes back one level: from the step to its message, then to the list of every message you sent with the files each one changed, then back to the chat.

Press Ctrl+O again on the navigator's lists for the full transcript, exactly as before, and Esc to come back. Leaving the navigator puts the prompt back in insert mode, ready to type. `/history` opens the list of messages directly. The navigator works the same inside a subagent's conversation, keeps working after a compaction (the summary is listed as an entry of its own), and sends nothing to the model.

### Web search

Web search works out of the box. Tau has a native MCP search built in as a tool, so there is no key to add and nothing to configure, and it is free with no limits. If you prefer Firecrawl, add your key through `/login`, then **Firecrawl Search**, and Tau will use the Firecrawl search backend instead. Their free plan includes 1,000 searches a month.

### Remote control and shared sessions

`/remote local` serves your session over your own Wi-Fi. It connects instantly and nothing leaves your network. `/remote global` opens a free Cloudflare HTTPS tunnel that works from anywhere, even on cellular (it needs `cloudflared`). Scan the QR code to pair, then read, prompt and approve tools from your phone while the work keeps running on your machine.

Start Tau with `tau --remote-local` to have it on from launch. When a phone first connects, press Y to remember it: it then reconnects to later sessions without a QR code, until you forget it with `/remote devices`. Local mode is plain HTTP on your network, so read the [security notes](docs/remote.md#security) first. [Setup, settings, WSL and platform notes](docs/remote.md).

The global link is also how you work together. Share that one link and your teammates can join the session and work in it with you.

### Python kernel in the loop

This is one of the biggest reasons Tau costs less than other agents. Tau has a persistent Python kernel, so anything Python can do, Tau can do too. Say you want insights from 20 CSV files. A typical agent works through them one at a time, which easily adds up to 30 turns. Every file it reads stays in the context window, so each turn costs more than the one before, and you pay again for the turns spent fixing mistakes on the way. Tau writes the whole workflow as one Python cell, runs it in a single turn and gets back only the result. The context stays clean, the logic sits in one place so problems are easy to spot, the answer is better, and the bill is much smaller.

CSV files are only one example. The same goes for counting and ranking things across a codebase, auditing many files at once, cross-checking data, or making the same change everywhere. The kernel keeps its state between cells, can call your other Tau tools from inside the code, and draws charts right in the terminal. Here it reads the GPS files of 72 storks in one cell and draws their journeys:

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-runs-python-in-54-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-runs-python-in-54-seconds.webp" alt="72 storks left 72 GPS files. Reading them one after the other fills the context window after 11 files. Tau reads all 72 in one Python cell, draws the map of their journeys in the terminal, and answers the next question with one more cell" width="100%">
  </picture>
</p>

### Browser automation

Tau can do in a browser what you can do: inspect your frontend design, check your email, compare prices, book you a flight. It uses a real Chrome window with real clicks and typing, and it reads the page console and network too, so errors in the app you are building come straight back to it.

**The browser is optional.** To turn it on, type `/tools`, go to **Browser** and press `→` (`←` turns it off). In cheap mode, switch with `/mode normal` first.

The Browser tool can also enter cross-origin iframes and replay saved flows with runtime parameters. Sensitive input is excluded from recordings. See [browser frames and flows](docs/browser-frames-and-flows.md) for usage and limits.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-browser-in-70-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-browser-in-70-seconds.webp" alt="Tau plans a trip in a real browser: it finds a hostel on Booking.com, picks the bed, stops before the personal details, saves photos of the sights and builds the walking route in Google Maps" width="100%">
  </picture>
</p>

### Subagents that stay alive

In most harnesses a subagent lives a short life: it gets spawned, does its job and dies. Tau treats a subagent like a real worker. You can name it, talk to it while it works and send it new instructions. When agents run in parallel and need to edit the same file, Tau makes them take turns, so their changes never overlap. And a finished agent doesn't die. It stays alive with all the context it gathered, so you can hand it the next task instead of paying for a fresh agent to read everything again. Each agent can also run on its own provider and model. You get better orchestration, no overlapping edits and a smaller bill.

**Open any subagent's conversation.** Every subagent has its own conversation, and you can open it while the agent works or after it is done. Click the agent in the chat, or open `/children` (every subagent of the session, running and finished) and press `o`, to see the task it was given, each tool it ran with its input and result, and its answer. `/children`, `/tasks` and `/diff` open even while Tau is working, and when only finished agents are left, the `agents done` pill under the prompt leads to them (↓, then Enter). Type to send an agent a follow-up: a running agent gets it at its next step, and a finished one picks up where it left off. `/stop` stops it, `/diff` shows the files it edited turn by turn in a diff you can scroll, and Esc takes you back to the main chat. Agents started in parallel each open on their own. Opening an agent sends nothing to the model, so it costs no tokens and the prompt cache keeps working.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-keeps-agents-alive-in-68-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-keeps-agents-alive-in-68-seconds.webp" alt="Three named subagents with their own models build a run of 14,015 dominoes. You open one of them while it works and tell it to make five turns, all three write to one file one after another, the run falls into the Great Wave, and a finished agent gets its next task: The Starry Night" width="100%">
  </picture>
</p>

### Configurable sub-agent model

Choose the model your sub-agents run on in `/config`, then **Sub-agent model**. Only sub-agents change: your main chat keeps its model, effort and cache.

- **Auto** (default): sub-agents work as before, each built-in agent on its usual model tier for your provider.
- **Same as main model**: every sub-agent runs on the model you are chatting with.
- **Custom**: pick a model and its effort for each provider, and sub-agents use the one saved for the provider you are on.
- **Global**: one provider, model and effort for every sub-agent, even when your main chat runs on another provider.

It applies to the built-in agents and to agent files that don't name their own model or provider. A sub-agent keeps its provider and model until it is done, even if you switch providers meanwhile, and keeps them when you send it a new task.

**Why it matters:** sub-agents do most of the reading and searching, so they send most of the requests. Code with Claude Opus, set **Global** to DeepSeek's `deepseek-flash`, and five parallel Explore agents search your codebase for a fraction of the cost while your main chat stays on Opus. Want sub-agents as sharp as your main chat instead? Pick **Same as main model**.

### Pay only for what you use

Tau thinks about your money and your preferences before anything else. A normal workflow doesn't need skills, agents or MCP servers, so you can leave them off and stay in cheap mode. When you need them, one command turns them on: `/mode normal`. You don't need an MCP server for things like diagrams or browser automation either, because those tools are built into Tau. Switch each of them on or off with `/tools`, so you pay less, or nothing, for what you don't use.

With an Anthropic key, the chat keeps its prompt cache for an hour instead of five minutes, so you can take a break without paying for the whole conversation again. [How it works](PROVIDERS.md#anthropic).

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-saves-tokens-in-28-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-saves-tokens-in-28-seconds.webp" alt="A cut-open house. Tau with nothing added is the ground floor: one “hi” costs 21,555 tokens. The project grows, and memory, optional tools, MCP servers, plugins, agents and skills come down as new rooms, each as big as the tokens it costs, up to 45,146. /mode cheap switches their lights off, and the same “hi” costs 16,409. /mode normal switches everything on again" width="100%">
  </picture>
</p>

### GitHub automation and repo management

The `/github` command brings common GitHub work into Tau through `gh`: inspect issues and pull requests, review repo state, triage labels/status, generate changelog notes, run wrap-up flows for stage/commit/push, and inspect workflow or release status before publishing changes.

### Scalable context across providers

Tau adapts context windows when switching between models and providers, so larger-context models can carry more history while smaller-context models stay usable.

### Fallback recovery

A configurable fallback system can move work to another model/provider when the current one fails or overloads.

### Session management and flexibility

Tree navigation, cloning, branching, and resume commands make long sessions easier to control without losing context.

### Run Tau from scripts and CI

`tau -p "your task"` runs one task with no interface, prints the answer and exits, so Tau fits in scripts, CI jobs, git hooks and pipes.
Use it to review code in CI, fix files in bulk, explain a log you pipe in, or produce JSON for your own tools.
You decide what it can see and do: choose its tools, allow only what the task needs, cap its turns, and read its cache and token numbers.
How to use it, with examples: **[PRINT-MODE.md](PRINT-MODE.md)**.

### Session info for your scripts

Commands run by Tau's Bash and PowerShell tools, including the ones you type with `!`, get `AI_AGENT=tau` and `TAU_SESSION_ID` (the id `/status` shows). When the model runs the command, it also gets `TAU_PROVIDER` and `TAU_MODEL` (a subagent reports its own), plus `TAU_EFFORT` for Anthropic, Bedrock, Vertex and Foundry models that have an effort level. Git hooks and scripts can use them to log which session and model made a change. The model never sees these values, so they cost no tokens.

### High-visibility monitoring and reporting

Tau separates live usage, session statistics, and final reports, so you can monitor consumption while still producing readable end-of-session summaries.

<p align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-shows-everything-in-66-seconds.avif" type="image/avif">
    <img src="https://raw.githubusercontent.com/AbdoKnbGit/tau/master/docs/tau-shows-everything-in-66-seconds.webp" alt="A pocket watch whose missing parts are built by three agents. /children lists the agents that are at work, a click opens each one, and the wheels get the teeth from their files. Ctrl+O shows every step and every changed line, /history every message with the files it changed, /diff every changed file, /context how full the window is, /statistics 99% of the input from the cache, /usage what is left of every plan, and /stats the whole year as tiles around the watch" width="100%">
  </picture>
</p>

### Reads the rules and skills your team already wrote

Switching from another tool? Tau reads `AGENTS.md`, Cursor `.cursor/rules/*.mdc`, Copilot `.github/instructions`, Cline, and Windsurf rules where they already sit. No migration, no conversion step.
Path-scoped rules load only when you touch a file they cover, and rules the original tool kept dormant stay dormant, so nothing bloats every request. Rules come from project files only, never from your global config for other tools.

Skills too: Tau loads `.agents/skills`, the folder Codex, opencode and Cline use, from your project and from `~/.agents/skills`, next to `.claude/skills`.
Skills in a sub-folder load when you open a file there. If two skills share a name, the `.claude` one wins, and editing any skill file asks first.

### Memory and self-learning

Tau remembers by itself, and each thing has one place:

| Where | What it holds | Who writes it |
| --- | --- | --- |
| Notes | What matters in this project | Tau, as you work |
| `/learn` | What holds in all your projects | Tau, once you switch it on |
| `CLAUDE.md` | Your own rules, for one project or for all | You |

With `/learn on`, Tau keeps what you say in general words ("always answer in short sentences"), who you are, and the traps of tools it ran into. It is one short list that opens every new chat, in any project and with any provider. `/learn ask` asks before each line, and `/learn undo` takes the last change back. It is off by default and adds at most about 1,400 tokens to a chat.

`/memory` shows all of it, and `/memory clean` tidies up old notes.

### Configurable worktree base

New worktrees start from your current commit by default, including unpushed commits.
Use `/config` to choose the remote's freshly fetched default branch instead. [Configuration and examples](docs/worktree-base.md).

### Plan mode

Plan mode lets Tau read your code and write a plan before it changes anything.
When you approve the plan, its file is renamed after the session's title, so `gentle-fluttering-narwhal.md` becomes `add-text-slugify.md` and is easy to find later.
Nothing is overwritten, and the plan's contents stay exactly the same.
Settings, commands and an example setup: [docs/plan-mode.md](docs/plan-mode.md).

---

## License

MIT
