# Agent Chats (bb-plugin-agent-chats)

A bb plugin that lists the Claude Code and Codex chats on the machine running
bb, grouped by project folder, and opens any of them in a chat view inside bb
(send, edit in place, fork, approve tool use), in a bb terminal tab, or in the
client's desktop app.

## Install

```sh
bb plugin install git:<repository-url>
```

The plugin is distributed only as a Git repository, never as a prebuilt npm
package. bb installs its npm dependencies and builds it on your machine at
install time. A local checkout installs with `bb plugin install <path>`.

## Surfaces

- **Agent chats** nav page (`/plugins/agent-chats/chats`): the chat list, or
  one chat's chat view where bb offers no side panel for it.
- **Claude Code & Codex chats**: a sidebar-footer disclosure with the same list.
- **Agent chat**: a side-panel tab holding one chat's chat view, available on
  thread pages, the New thread screen, and the Agent chats page.

The list is a foldable tree: project folder → Claude Code / Codex → chats,
newest first, the first 15 per group with "Show more" for the rest. Forks are nested under the chat
they came from, at most two levels deep (deeper forks are lifted to the second
level). Chats the Claude and Codex desktop apps started without a project
share one "Chats without a project" folder. A Claude app chat appears once,
under the title the app shows, even when the app ran it on several Claude Code
sessions (read from the app's records, verified on Windows). A filter matches project names, paths, and chat titles; a rescan
button rereads both stores. The list updates live while either store changes.

## Opening a chat

A row click opens the target chosen in Settings (default: chat view). Hover
actions offer all three targets; a long press (touch) or right-click offers the
chat view and the bb terminal.

| Client      | `view` (default)                   | `bb`                                    | `app`                          |
|-------------|------------------------------------|-----------------------------------------|--------------------------------|
| Claude Code | chat view in the page's side panel | `claude --resume <id>` in a bb terminal | `claude://resume?session=<id>` |
| Codex       | chat view in the page's side panel | `codex resume <id>` in a bb terminal    | `codex://threads/<id>`         |

- **Chat view.** Opens in the side panel of the page on screen; where bb has no
  side panel for it, on the Agent chats page. It shows the conversation with
  bb's components (markdown, diffs, tool rows), and lets you send, stop, answer
  approvals and questions, edit any of your messages in place, and fork from
  any message. Local file links in messages (`src/a.ts`, `./a.ts#L12`,
  `file:///…`, `C:\a.ts:12`) open in bb's file preview, resolved against the
  chat's folder.
  - **Claude Code edit:** before the edit, the view lists the files that will
    be restored to their state before the edited message (files changed by
    Claude's file tools; shell-command changes are not undone). Editing the
    first message starts a new chat, because Claude Code cannot rewrite it in
    place.
  - **Codex edit:** reverts the thread's history from that turn; Codex does not
    undo file changes.
  - Edit and fork are refused while a turn runs; wait for it or stop it.
  - **Reading a chat:** runs of tool calls fold into one row ("19 tool calls ·
    4 min"; live, naming the latest call, while the turn runs), the agent's
    thinking folds into its own rows, and a "Thinking…" line shows while a
    turn starts. Date separators, each finished turn's duration, and each
    message's time on hover. Long messages fold until opened. AskUserQuestion
    shows the questions with the answers given; a background subagent's
    report sits inside the Agent call that started it. Codex chats also show
    interrupted and failed turns, context compactions, viewed images, and
    waits. Tool rows write paths inside the chat's folder relative to it.
  - **Long Claude app chats:** the Claude app continues a long chat in new
    session files after compactions. The chat view follows them back and
    shows the whole conversation; messages from earlier files can be read and
    copied, not edited or forked from, and their tool calls show without
    input and output. Long chats stream: the view opens with the latest part,
    loads older pages as you scroll up, and renders only what is near the
    screen, so they stay light on phones.
  - **Questions:** when Claude Code or Codex asks you questions during a
    turn, they show as a form: pick a choice, several where allowed, or
    "Other" to type your own answer; several questions come one at a time.
    Questions that stay open after a turn show too: the Claude app's
    next-step box, whose buttons send their reply as your message, and Codex
    questions asked without waiting, answered or as the same form.
  - **Message actions:** copy any message or reply, fork from a reply as from
    your message; on touch screens a long press opens a message's actions.
    "Jump to latest" returns to the end after scrolling up, and "Your
    messages" in the header jumps to any of your messages.
  - **Composer:** attach files with the paperclip or by pasting images, and
    pick the model and effort for your next message in one picker: the
    client's models one per line, the selected model's efforts in a row below. Images reach the model as images; other files are saved
    and named by path in the message, for the agent to read. The controls
    share one line with Send; on a phone the composer is one line until you
    tap it.
  - **Usage limits:** right-click (or long-press) the chat header to see the
    client's plan limits as rings with the percent used and the reset time:
    Claude Code's 5-hour and weekly windows, and whichever windows your Codex
    plan has. Claude Code's figures come from an SDK call marked experimental.
  - **Permissions:** the same menu switches the chat's permission mode.
    Claude Code: Ask, Accept edits, Plan, Auto, Don't ask, Bypass (at once on
    a running session; Bypass from the next message if a turn runs). Codex:
    Read only, Workspace, Full access (from your next message). The chat's
    current mode is read from its session and shown selected.
- **bb terminal.** Runs the resume command in the chat's folder. On a thread
  page the terminal belongs to that thread (unless the thread runs on another
  machine) and opens in its side panel; elsewhere it is a host terminal shown
  in the page's side panel or on the Agent chats page.
- **Desktop app.** Opens the deep link above through the OS URL handler.

## Starting a new chat

Each Claude Code and Codex folder of a project has a "New chat" button. It
opens an empty chat view; your first message starts the chat in the project's
folder, and the list then opens the folders down to the new chat and
highlights it. The button's arrow, a right-click, or a long press offers the
other targets instead: `claude` / `codex` in a bb terminal tab in that folder,
or the client's desktop app on its new-chat screen
(`claude://code/new?folder=…`, `codex://threads/new?path=…`), where you send
the first message. New chats start only in folders the list already shows.

In "Chats without a project", the button opens the desktop app's new-chat
screen without a folder, so the app makes the chat's folder as it does for
its own chats. It is hidden on phones.

## Running chats

A chat whose agent is working shows a spinner before its title; a Claude Code
chat waiting for your approval shows a bell. A folded project, client folder,
fork list, "Side chats" folder, or "Show more" row shows how many chats below
it are running or waiting.

- **Claude Code**: read from the live-session records Claude Code keeps in
  `<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json` (`busy` → running,
  `waiting` → waiting); records whose process has exited are ignored. These
  records are internal to Claude Code and may change in a future version.
- **Codex** records no live status, so a Codex chat counts as running while the
  last turn in its rollout file has started but not finished and its newest
  event is less than 10 minutes old. A turn silent for longer (a long tool
  step, or an approval waiting in a Codex client) shows as not running until
  Codex writes again, and a turn left open by a crashed Codex clears after the
  same 10 minutes. Codex chats are never shown as waiting.

## Settings

- `claudeOpener` — `view` | `bb` | `app` (default `view`): what a click on a
  Claude Code chat opens.
- `codexOpener` — `view` | `bb` | `app` (default `view`): the same for Codex.
- `includeBbChats` — also list chats bb itself started (default off): Codex
  threads whose originator is bb, and chats whose folder is inside bb's data
  folder.

## Requirements

- bb with the Plugin SDK the plugin was built against (see `engines` in
  `package.json`). The host entry runs in bb's own Node runtime, not the
  system Node.
- The Codex list reads `state_<n>.sqlite` through `node:sqlite` (Node 22.5 or
  later); fork origins of compressed Codex rollouts (`.zst`) need zstd support
  in `node:zlib` (Node 22.15+ / 23.8+). Without `node:sqlite` the Codex list
  shows a warning instead; without zstd those chats are listed without their
  fork origin.
- Claude Code: the `claude` CLI installed and signed in. The plugin looks for
  `claude` (`claude.exe` on Windows) on PATH, then in `~/.local/bin` and
  `~/.claude/local`; npm's `.cmd`/`.ps1` shims are not used.
- Codex: the `codex` CLI on PATH, signed in, with `codex app-server`. The chat
  view opts in to the app-server's experimental API (`thread/revert`,
  `thread/fork`, and others); a Codex version without them cannot drive the
  chat view.
- Desktop apps: only for the `app` target.
- Messages sent from the chat view run under your Claude Code or Codex account
  and count against its plan and limits.
- Tested on Windows only. macOS and Linux code paths exist but are untested.

## Privacy

- Listing reads metadata only: for Claude Code, the first and last 256 KB of
  each `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/*/<uuid>.jsonl` (folder,
  title, first prompt, fork origin), reading on past the first 256 KB only
  while the folder or first prompt is still missing; on Windows, the Claude
  app's chat records under `%LOCALAPPDATA%/Claude-Data` (title, folder, fork
  origin, current session); for Codex, the `threads` table of
  `<CODEX_HOME or ~/.codex>/state_<n>.sqlite`, opened read-only (archived and
  subagent threads are skipped), and the first line of each rollout file for
  its fork origin.
- Running status reads Claude Code's live-session records
  (`<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/*.json`: session id, process id,
  status) and the last 256 KB of a Codex rollout file written in the last 10
  minutes (turn start and end events and their times).
- The chat view reads the open chat's full conversation: Claude Code through
  the Claude Agent SDK, Codex through `codex app-server`.
- Sending, editing, and forking run your own `claude` (through the Claude Agent
  SDK) and `codex app-server`. They talk to Anthropic and OpenAI as those
  tools always do and write the results to their own stores.
- Editing a Claude Code message restores files on disk (see above).
- Files attached in the chat view are saved under `attachments/` in the plugin
  data folder and kept there, since the agent may read them later in the
  chat; images also go to the model inline (Claude Code) or by path (Codex).
- The plugin writes `fork-origins.json` in its plugin data folder. It sends
  nothing anywhere else.

## Project settings in the Claude Code chat view

The chat view starts Claude Code through the Claude Agent SDK with
`settingSources: ["user", "project", "local"]` and the chat's folder as `cwd`.
So the same files apply as in a terminal session there: `~/.claude/settings.json`,
the project's `.claude/settings.json` and `.claude/settings.local.json`,
including their permission rules and hooks. A tool call those rules do not
settle is asked in the chat view (Allow / Deny). File checkpointing is enabled
so that edits can restore files.

Codex approvals in the chat view offer Allow, Allow for this chat, and Deny;
Codex questions with options are asked there too. MCP elicitation requests are
declined.

## Architecture

Three entries: the app (`src/app.tsx`) in bb's UI, the server (`src/server.ts`) in the
bb daemon, and the host entry (`src/host.ts`) on bb's primary host, which holds
both chat stores. The server forwards the app's calls to the host and relays
its signals over realtime channels.

Entries (`src/`):

- `src/app.tsx` — app entry: nav page, sidebar-footer list, Agent chat tab, thread-page terminal opener.
- `src/server.ts` — server entry: settings, listing refresh and deltas, store watch service, bb terminals, new chats.
- `src/host.ts` — host entry: scan, watch, locate, open in app, new chats, chat drivers per open chat.

`src/shared/` — used by more than one entry:

- `contract.ts` — RPC contracts (app ↔ server, server ↔ host), host signals, chat view types.
- `listing.ts` — listing versions and deltas shared by the server and the app.
- `text.ts` — text helpers.

`src/host/` — the chat list, read on the primary host:

- `chat-index.ts` — chat index: scan and watch the stores, project grouping, fork tree, fork cache.
- `claude-store.ts` — Claude Code session files: metadata and fork origin.
- `claude-desktop.ts` — Claude app chat records: one row per app chat, with the app's title.
- `activity.ts` — running status: Claude Code's live-session records and Codex rollouts' last turn.
- `codex-store.ts` — Codex thread index (`node:sqlite`) and rollout fork origins.
- `scanned-chat.ts` — scanned-chat record and path helpers.
- `launch.ts` — desktop app deep links (open a chat, new chat) and the folder check.
- `attachments.ts` — saves files attached in the chat view for the agents.

`src/chat/` — chat view drivers, run by the host entry:

- `hub.ts` — per-chat view state: status, pending requests, numbered events.
- `claude.ts` — Claude Code driver (Claude Agent SDK): history, send, stop, edit with file restore, fork, approvals.
- `codex.ts` — Codex driver (`codex app-server` JSON-RPC): history, send, stop, edit by revert, fork, approvals.
- `tools.ts` — tool-call presentation: icon, summary, links, output.

`src/app/` — the UI:

- `chat-tree.tsx` — the chat list: filter, project / client / fork tree, row actions, New chat buttons, status line.
- `chat-view.tsx` — the chat view and a new chat's view: state and events, edit / fork, approvals, file links, jump to latest, your messages.
- `chat-items.tsx` — how entries read: messages with their actions, folded runs of work, thinking, dates, turn durations.
- `composer.tsx` — the message box: attachments, model and effort.
- `long-press.ts` — long press and right-click for actions, in the tree and the chat view.
- `use-chats.ts` — app hooks: live listing (deltas over realtime), fold state, chat title, revealing a new chat.
- `routes.ts` — Agent chats page path and sub-paths; opens a chat view or a new chat's view in the side panel.
- `terminal-opening.ts` — shows a started bb terminal on the thread page or the Agent chats page.
- `file-links.ts` — resolves local file links in messages against the chat's folder.
- `icon-action.tsx` — icon button with a two-line tooltip.

Other:

- `src/components/ui/`, `src/lib/` — local UI primitives (button, input, tooltip, context menu, icon) and helpers, imported as `@/…`.
- `icons/agent-chats.svg` — plugin icon.
- `*.test.ts`, `*.test.tsx` — Vitest tests, next to the code they test.

## Development

```sh
npm install
npm run typecheck     # tsc -p .
npx vitest run        # or: npm test
bb plugin install .   # once
bb plugin dev         # rebuild and reload on save
bb plugin build       # dist/app.js, dist/server.js, dist/host.js
```

## Third-party notice

The chat view uses the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`).
This repository does not contain it: it is a declared dependency that npm
fetches when bb installs the plugin, and `bb plugin build` bundles it into
`dist/host.js` on your machine (`dist/` is not committed). The SDK is not open
source. Its license reads:

> © Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements
> outlined here: https://code.claude.com/docs/en/legal-and-compliance.

Its optional platform package (for example
`@anthropic-ai/claude-agent-sdk-win32-x64`, a native `claude` binary) is under
the same terms. bb's git installs omit optional dependencies, and the plugin
looks for the `claude` CLI you installed first.

## License

MIT; see [LICENSE](LICENSE). The license covers this repository's code only,
not the Claude Agent SDK or other dependencies, which keep their own terms.
