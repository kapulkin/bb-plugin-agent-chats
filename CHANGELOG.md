# Changelog

## 0.1.0 (unreleased)

First release.

### Features

- Lists Claude Code and Codex chats from the machine running bb, grouped by project folder and client, with a filter over projects and chats; each client group shows its newest 15 chats and loads more on request.
- Nests forked chats under the chat they were forked from, up to two fork levels.
- Groups chats that the Codex and Claude apps started without a project under one "Chats without a project" folder.
- Lists each Claude app chat once, under the title the app shows (renames included), in the app's project and fork tree (detached chats at the top level), instead of one row per session the app ran it on.
- Shows Claude app side chats in a foldable "Side chats" folder under the chat they were opened from.
- Keeps the list current while bb runs: the chat stores are watched and only changed rows are sent to open lists.
- Marks chats whose agent is working with a spinner, and Claude Code chats waiting for approval with a bell; folded folders count them. Claude Code status comes from its live-session records; a Codex chat counts as running while its last turn is open and active within 10 minutes.
- Shows the list on its own Agent chats page and in a sidebar-footer panel, with the clients' official logos.
- Opens a chat in a chat view by default, as a tab in the side panel of the current page, or on the Agent chats page where no side panel is available.
- The chat view sends messages, edits any message in place, forks at a message, answers approvals and questions, shows tool calls as readable rows, and opens local file links in bb's file preview. Editing a Claude Code message first undoes the file changes made after it; Codex edits change the conversation only.
- The chat view folds runs of tool calls into one row (live while the turn runs) and the agent's thinking into its own rows, shows "Thinking…" while a turn starts, date separators, each turn's duration, and message times on hover, and folds long messages.
- Messages and replies can be copied, and replies forked from; on touch screens a long press opens a message's actions. "Jump to latest" and a list of your messages help in long chats.
- The chat view shows AskUserQuestion answers, a subagent's report inside its Agent call, and in Codex chats interrupted and failed turns, context compactions, viewed images, and waits. Tool rows show paths relative to the chat's folder and programs by name.
- The composer attaches files (picker or pasted images) and picks the model and effort for the next message, in one picker on the same line as Send; on a phone it is one line until tapped.
- A Claude app chat that was compacted and continued in new session files shows its whole conversation, not just the part since the last compaction; earlier messages are read-only.
- Notices about sessions a Claude app chat started, and messages from other sessions, show apart from your messages with their source ("Session "…" finished a turn", "Message from session "…""), and cannot be edited or forked from.
- An open chat that is working in the Claude app, a terminal, or the Codex app updates live: the view reloads as the chat's files change, and follows the chat when the Claude app continues it in a new session file.
- Questions Claude Code (AskUserQuestion) or Codex asks during a turn show as a form in the chat view: choices as radio buttons or checkboxes, "Other" with your own text, several questions one at a time.
- The Claude app's next-step box (a question with replies as buttons at the end of a turn) shows in the chat view; pressing a reply sends it as your message.
- Codex questions that do not wait for an answer show in the chat view: answered ones with your answers, open ones as a form whose answers are sent as the Codex app sends them.
- Long chats stream: the chat view opens with the latest part, loads older pages while you scroll up, and renders only the messages near the screen; folded rows render their contents only when opened. Opening and scrolling a long chat no longer freezes phones.
- The chat header's context menu shows the client's plan usage limits (5 hours, week) as rings with the percent used, and switches the chat's permission mode (Claude Code's six modes, Codex's read only, workspace, and full access presets).
- In a Claude Code chat, subagent reports, messages from other sessions, summaries of compacted history, and background-task notices show apart from your messages, folded or as notices, and cannot be edited or forked from.
- Opens a chat in a bb terminal tab with `claude --resume` or `codex resume`; on a thread page the terminal belongs to that thread.
- Opens a chat in the Claude or Codex desktop app.
- Long press on touch screens, or right-click, shows a chat's actions.
- A "New chat" button on each Claude Code and Codex folder of a project starts a chat there in a chat view; the first message starts the chat, and the list reveals it. The button's arrow, a right-click, or a long press offers a bb terminal or the client's desktop app instead.
- In "Chats without a project", the Claude Code folder's "New chat" button opens the Claude app, which makes the chat's folder itself; it is hidden on phones. The Codex folder there has no button, because Codex's new-chat link cannot ask for a chat without a project.
- Settings: `claudeOpener` and `codexOpener` (`view`, `bb`, `app`; default `view`), and `includeBbChats` (default off).

### Development history

- Removed the VS Code targets for both clients.
- Removed the external terminal window target; the bb terminal tab covers it.
- Changed the default opener to the chat view.
- Attached the bb terminal to the thread on screen, so it opens in that thread's side panel.
- Read compressed Codex rollouts (`.jsonl.zst`) when resolving fork origins.
- Sent listing updates as incremental, versioned deltas instead of full listings.
- Opened the chat view in the side panel of the current page.
- Opened local file links from chat messages in bb's file preview.
- Added long-press and right-click actions on chat rows.
