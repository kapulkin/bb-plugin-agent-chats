// Claude Code chats in the chat view, through the Claude Agent SDK: history
// from the session file, sending, stopping, editing in place (files rewound
// first), forking, and tool approvals.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  forkSession,
  getSessionMessages,
  query,
  type EffortLevel,
  type ModelInfo,
  type Options,
  type PermissionMode as ClaudePermissionMode,
  type PermissionResult,
  type Query,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  attachmentNames,
  ChatSession,
  clip,
  NO_SEND_OPTIONS,
  noticeItem,
  pendingUserItem,
  withAttachedFiles,
  withTimeout,
  type SendOptions,
  type SentImage,
} from "./hub";
import type { ChatItem, ChatModel, ChatModels, ChatPermissions, ChatQuestion, ChatQuota, ChatState, EditPreview, PermissionMode } from "../shared/contract";
import { newestRecord } from "./records";
import { earlierMessages } from "./claude-earlier";
import { outputText, presentClaudeTool, relativePaths } from "./tools";
import { errorMessage, isSystemReminder } from "../shared/text";

type Block = Record<string, unknown>;

// ---------------------------------------------------------------- history

function blocks(message: unknown): Block[] | string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? (content.filter((b) => b && typeof b === "object") as Block[]) : [];
}

/**
 * A user record that starts a turn: text, as opposed to a record that only
 * carries tool results. Its text may be the user's prompt or text Claude Code
 * put in the user's place (`userTextKind`).
 */
function startsTurn(message: SessionMessage): boolean {
  if (message.type !== "user" || message.parent_tool_use_id !== null) return false;
  const content = blocks(message.message);
  if (typeof content === "string") return content.trim() !== "";
  return content.some((b) => b.type === "text") && !content.some((b) => b.type === "tool_result");
}

/**
 * The runtime fields of a session message that the SDK's type leaves out.
 * `origin` says who wrote a user record (`human`, `peer` for another session,
 * `task-notification`, ...; observed with Claude Code 2.1.325 and passed on by
 * the SDK); `turnOrigin` (`host_synthetic` for text the Claude app wrote) is
 * only in the session file.
 */
type SessionRecord = SessionMessage & {
  is_meta?: unknown;
  isCompactSummary?: unknown;
  origin?: { kind?: unknown; name?: unknown; body?: unknown } | null;
  turnOrigin?: unknown;
};

/** Every `<system-reminder>` block, which the client adds to brief the model. */
const REMINDER_BLOCKS = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function allText(message: SessionMessage): string {
  const content = blocks(message.message);
  if (typeof content === "string") return content;
  return content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
}

const TASK_NOTIFICATION = /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/;

export type UserTextKind = "prompt" | "agent" | "summary" | "meta" | "task" | "peer" | "session";

/**
 * Who wrote a turn-starting user record. Claude Code puts other agents'
 * messages in the user's place: a subagent's report marked `isMeta` with the
 * text in `<agent-message>`; another session's message with `origin.kind`
 * `peer` and the text in `<cross-session-message>`; a summary of compacted
 * history marked `isCompactSummary`; a background task's end as a
 * `<task-notification>`. The Claude app adds notices about the sessions a chat
 * started: a `<system-reminder>` with a `<side-sessions-event>` and no
 * `origin`. A record with `origin.kind` `human` is the user's own; one with no
 * `origin` (older Claude Code) is when text of its own is left once the
 * reminder blocks are taken out. Only `prompt` is the user's own.
 */
export function userTextKind(message: SessionMessage): UserTextKind {
  const record = message as SessionRecord;
  if (record.isCompactSummary === true) return "summary";
  const text = allText(message);
  const origin = typeof record.origin?.kind === "string" ? record.origin.kind : undefined;
  if (origin === "peer" || text.includes("<cross-session-message")) return "peer";
  if (record.is_meta === true) return text.includes("<agent-message") ? "agent" : "meta";
  if (origin === "task-notification" || TASK_NOTIFICATION.test(text)) return "task";
  if (origin === "human") return "prompt";
  if (origin !== undefined) return "meta";
  const own = text.replace(REMINDER_BLOCKS, "").trim();
  if (own === "" || own.startsWith("<side-sessions-event")) return text.includes("you started") ? "session" : "meta";
  if (record.turnOrigin === "host_synthetic") return "meta";
  return "prompt";
}

/** A message the user wrote, which the view lets them edit and fork from. */
function isUserPrompt(message: SessionMessage): boolean {
  return startsTurn(message) && userTextKind(message) === "prompt";
}

/** Strip a block's common two-space indent, which Claude Code adds to a subagent's report. */
function dedent(text: string): string {
  const lines = text.split("\n");
  return lines.every((line) => line === "" || line.trim() === "" || line.startsWith("  "))
    ? lines.map((line) => line.slice(2)).join("\n")
    : text;
}

/** How a turn-starting record that the user did not write is shown. */
function otherUserTextItem(message: SessionMessage, kind: Exclude<UserTextKind, "prompt">): ChatItem {
  const text = allText(message);
  const base = { id: message.uuid, turnId: null, tool: null, patches: null, editable: false } as const;
  if (kind === "peer") {
    const origin = (message as SessionRecord).origin;
    const name = typeof origin?.name === "string" && origin.name !== "" ? origin.name : /<cross-session-message[^>]*from-name="([^"]*)"/.exec(text)?.[1];
    const inner = /<cross-session-message[^>]*>\n?([\s\S]*?)(?:<\/cross-session-message>|$)/.exec(text)?.[1];
    const body = typeof origin?.body === "string" && origin.body !== "" ? origin.body : (inner ?? text);
    return { ...base, kind: "agent", label: name === undefined ? "Message from another session" : `Message from session "${name}"`, text: body.trim() };
  }
  if (kind === "session") {
    const shown = text.replace(/<\/?system-reminder>/g, "").trim();
    const event = /The session "([^"]+)" you started(?: \([^)]*\))? ([^.\n]+)/.exec(shown);
    return { ...base, kind: "agent", label: event === null ? "Update from the sessions this chat started" : `Session "${event[1]}" ${event[2]}`, text: shown };
  }
  if (kind === "task") {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim();
    return { ...base, kind: "notice", text: summary !== undefined && summary !== "" ? summary : "A background task finished" };
  }
  if (kind === "summary") return { ...base, kind: "agent", label: "Summary of the earlier conversation", text };
  if (kind === "meta") return { ...base, kind: "agent", label: "Added by Claude Code", text };
  const body = /<agent-message[^>]*>\n?([\s\S]*?)<\/agent-message>/.exec(text)?.[1] ?? text;
  // A subagent's report comes after a frame the harness writes, and indented.
  const handBack = /^\[Subagent hand-back\][^\n]*\n/.exec(body);
  return handBack === null
    ? { ...base, kind: "agent", label: "Message from another agent", text: body.trim() }
    : { ...base, kind: "agent", label: "Subagent report", text: dedent(body.slice(handBack[0].length)).trim() };
}

function promptText(message: SessionMessage): string {
  const content = blocks(message.message);
  if (typeof content === "string") return content;
  const texts = content.filter((b) => b.type === "text").map((b) => String(b.text ?? ""));
  // A reminder block before the prompt (the Claude app sends one for a chat
  // without a project) briefs the model; the view shows the prompt only.
  const shown = texts.filter((text) => !isSystemReminder(text));
  return (shown.length > 0 ? shown : texts).join("\n");
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b === "object" && "text" in b ? String(b.text) : "")).join("\n");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

/** A unified patch for one Edit/Write call, so the view can show it as a diff. */
function patchFor(name: string, input: Record<string, unknown>): { path: string; diff: string } | null {
  const file = typeof input.file_path === "string" ? input.file_path : null;
  if (file === null) return null;
  const lines = (text: unknown) => (typeof text === "string" ? text.split("\n") : []);
  const hunk = (before: string[], after: string[]) =>
    [`@@ -1,${before.length} +1,${after.length} @@`, ...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)].join("\n");
  const header = (body: string) => `--- a/${file}\n+++ b/${file}\n${body}\n`;
  if (name === "Write") return { path: file, diff: header(hunk([], lines(input.content))) };
  if (name === "Edit") return { path: file, diff: header(hunk(lines(input.old_string), lines(input.new_string))) };
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    const body = input.edits
      .map((e) => (e && typeof e === "object" ? hunk(lines((e as Block).old_string), lines((e as Block).new_string)) : ""))
      .join("\n");
    return { path: file, diff: header(body) };
  }
  return null;
}

/** When a session record was written, from the `timestamp` the SDK passes through. */
function recordTime(message: SessionMessage): number | undefined {
  const at = Date.parse(String((message as { timestamp?: unknown }).timestamp ?? ""));
  return Number.isFinite(at) ? at : undefined;
}

/** The questions an AskUserQuestion call asks, without answers yet. */
function questionsOf(input: Record<string, unknown>): { question: string; answer: string | null }[] {
  const questions = Array.isArray(input.questions) ? (input.questions as Block[]) : [];
  return questions.filter((q) => typeof q.question === "string").map((q) => ({ question: String(q.question), answer: null }));
}

/**
 * Fill in the answers from an AskUserQuestion result, which Claude Code
 * writes as `"<question>"="<answer>"` pairs (observed with Claude Code 2.1.325).
 */
export function answerQuestions(
  questions: { question: string; answer: string | null }[],
  result: string,
): { question: string; answer: string | null }[] {
  return questions.map(({ question }) => {
    const start = result.indexOf(`"${question}"="`);
    if (start === -1) return { question, answer: null };
    const from = start + question.length + 4;
    // The answer ends at the quote that closes the pair: before `, "`, `. `, or the end.
    const close = /"(?=, "|\. |\.$|$)/.exec(result.slice(from));
    return { question, answer: close === null ? null : result.slice(from, from + close.index) };
  });
}

/** The id an `<agent-message from="…">` came from: a background subagent's task id. */
function agentMessageSender(message: SessionMessage): string | null {
  return /<agent-message from="([^"]+)">/.exec(allText(message))?.[1] ?? null;
}

/**
 * Background subagents' task ids with the Agent call that started each: a
 * task notification names both. Their reports go inside that call's row.
 */
function agentCalls(messages: SessionMessage[]): Map<string, string> {
  const calls = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== "user" || !startsTurn(message) || userTextKind(message) !== "task") continue;
    const text = allText(message);
    const task = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    const call = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1];
    if (task !== undefined && call !== undefined) calls.set(task.trim(), call.trim());
  }
  return calls;
}

/**
 * Map a session's messages to chat items; tool results fill their tool item.
 * `cwd` is the chat's folder: tool rows name paths inside it relative to it.
 */
export function mapClaudeMessages(messages: SessionMessage[], cwd: string | null = null): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ChatItem>();
  const calls = agentCalls(messages);
  for (const message of messages) {
    if (message.parent_tool_use_id !== null) continue;
    const at = recordTime(message);
    const stamp = at === undefined ? {} : { at };
    if (message.type === "user") {
      if (startsTurn(message) && !isUserPrompt(message)) {
        const kind = userTextKind(message) as Exclude<UserTextKind, "prompt">;
        // A background subagent's report, and the notice that it finished, belong to its Agent call.
        if (kind === "agent" || kind === "task") {
          const task = kind === "agent" ? agentMessageSender(message) : /<task-id>([^<]+)<\/task-id>/.exec(allText(message))?.[1]?.trim();
          const call = task == null ? undefined : tools.get(calls.get(task) ?? "");
          if (call?.tool) {
            if (kind === "agent") call.tool.report = otherUserTextItem(message, "agent").text ?? "";
            continue;
          }
        }
        items.push({ ...otherUserTextItem(message, kind), ...stamp });
        continue;
      }
      if (isUserPrompt(message)) {
        const content = blocks(message.message);
        const images = typeof content === "string" ? 0 : content.filter((b) => b.type === "image").length;
        items.push({
          id: message.uuid,
          kind: "user",
          turnId: null,
          text: promptText(message),
          tool: null,
          patches: null,
          editable: true,
          ...stamp,
          ...(images > 0 ? { attachments: Array.from({ length: images }, (_, i) => (images === 1 ? "Image" : `Image ${i + 1}`)) } : {}),
        });
        continue;
      }
      const content = blocks(message.message);
      if (typeof content === "string") continue;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        const tool = tools.get(String(block.tool_use_id));
        if (tool?.tool) {
          const result = toolResultText(block.content);
          tool.tool.output = outputText(result);
          tool.tool.status = block.is_error === true ? "failed" : "completed";
          if (tool.tool.answers !== undefined) tool.tool.answers = answerQuestions(tool.tool.answers, result);
        }
      }
      continue;
    }
    if (message.type !== "assistant") continue;
    const content = blocks(message.message);
    if (typeof content === "string") {
      items.push({ id: message.uuid, kind: "assistant", turnId: null, text: content, tool: null, patches: null, editable: false, ...stamp });
      continue;
    }
    content.forEach((block, index) => {
      const base = { id: `${message.uuid}#${index}`, turnId: null, tool: null, patches: null, editable: false, ...stamp } as const;
      if (block.type === "text" && String(block.text ?? "").trim() !== "") {
        items.push({ ...base, kind: "assistant", text: String(block.text) });
      } else if (block.type === "thinking" && String(block.thinking ?? "").trim() !== "") {
        items.push({ ...base, kind: "thinking", text: String(block.thinking) });
      } else if (block.type === "tool_use" && String(block.name ?? "") === NEXT_STEP_TOOL) {
        // The Claude app's next-step box: a question and replies offered as buttons.
        const input = (block.input ?? {}) as Record<string, unknown>;
        const actions = (Array.isArray(input.actions) ? input.actions : [])
          .map((action) => (action !== null && typeof action === "object" ? String((action as { label?: unknown }).label ?? "") : ""))
          .filter((label) => label.trim() !== "");
        const ask = typeof input.ask === "string" ? input.ask.trim() : "";
        if (ask !== "" || actions.length > 0) items.push({ ...base, id: String(block.id ?? base.id), kind: "nextStep", text: ask, actions });
      } else if (block.type === "tool_use") {
        const name = String(block.name ?? "tool");
        const input = (block.input ?? {}) as Record<string, unknown>;
        const patch = patchFor(name, input);
        const view = presentClaudeTool(name, input);
        const item: ChatItem = {
          ...base,
          id: String(block.id ?? base.id),
          kind: "tool",
          text: null,
          tool: {
            name,
            ...view,
            summary: relativePaths(view.summary, cwd),
            input: clip(JSON.stringify(input, null, 2)),
            output: null,
            status: "running",
            ...(name === "AskUserQuestion" ? { answers: questionsOf(input) } : {}),
          },
          patches: patch === null ? null : [patch],
        };
        tools.set(item.id, item);
        items.push(item);
      }
    });
  }
  return items;
}

/** Where an in-place edit of `uuid` resumes, and whether it is the first or the last prompt. */
export function editPlan(
  messages: SessionMessage[],
  uuid: string,
): { kept: string | null; dropsTurn: string | null; first: boolean } {
  const index = messages.findIndex((m) => m.uuid === uuid);
  if (index === -1 || !isUserPrompt(messages[index]!)) throw new Error("The message to edit is no longer in this chat");
  // Turns also start at messages the user did not write; the CLI counts them as turns.
  const promptIndexes = messages.flatMap((m, i) => (startsTurn(m) ? [i] : []));
  const isLast = promptIndexes.at(-1) === index;
  return {
    kept: index === 0 ? null : messages[index - 1]!.uuid,
    // The CLI validates a single dropped turn; editing an earlier prompt drops several.
    dropsTurn: isLast ? uuid : null,
    first: promptIndexes[0] === index,
  };
}

/** The last entry of the turn containing `itemId` (a prompt or a reply), for forking. */
export function forkPoint(messages: SessionMessage[], itemId: string): string {
  const uuid = itemId.split("#")[0]!;
  const index = messages.findIndex((m) => m.uuid === uuid);
  if (index === -1) throw new Error("The message to fork from is no longer in this chat");
  const nextPrompt = messages.findIndex((m, i) => i > index && startsTurn(m));
  return messages[(nextPrompt === -1 ? messages.length : nextPrompt) - 1]!.uuid;
}

// ---------------------------------------------------------------- driver

/**
 * The installed `claude` executable, so the SDK runs the user's own Claude
 * Code; undefined lets the SDK resolve its own. The SDK spawns it without a
 * shell, so Windows takes only `claude.exe`, never npm's `.cmd`/`.ps1` shims.
 * The installer's folders are tried after PATH, which apps started from the
 * macOS GUI get without them.
 */
export function claudeExecutable(
  pathVariable = process.env.PATH ?? "",
  home = homedir(),
  windows = process.platform === "win32",
): string | undefined {
  const name = windows ? "claude.exe" : "claude";
  const dirs = [
    ...pathVariable.split(windows ? ";" : ":").filter((dir) => dir !== ""),
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** How long a files-only resume may take before it is closed. */
const REWIND_TIMEOUT_MS = 15_000;

/** Read `q` to its end, closing it when that takes longer than `ms`. */
export async function drainQuery(q: AsyncIterable<unknown> & { close(): void }, ms: number): Promise<void> {
  const drained = (async () => {
    for await (const _ of q) {
      // Drain until the CLI exits.
    }
  })().catch(() => undefined);
  await withTimeout(drained, ms, "timed out").catch(() => q.close());
}

/** Streaming prompt input: the query stays open for more messages until closed. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  /** Queue a message; images go before its text, as Claude Code sends pasted images. */
  push(text: string, images: SentImage[] = []): void {
    const content =
      images.length === 0
        ? text
        : [
            ...images.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mime, data: image.data } })),
            { type: "text" as const, text },
          ];
    this.queued.push({ type: "user", message: { role: "user", content } as SDKUserMessage["message"], parent_tool_use_id: null });
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      while (this.queued.length > 0) yield this.queued.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

export class ClaudeChat {
  /** `bypass`: the query may switch to `bypassPermissions`, which needs `allowDangerouslySkipPermissions` at its start. */
  private live: { query: Query; input: PromptQueue; bypass: boolean } | null = null;
  private running = false;
  private closeWhenIdle = false;
  private readonly tools = new Map<string, ChatItem>();
  /** The model and effort the user picked in the view; the client's defaults until then. */
  private readonly picked: { model?: string; effort?: string; permissionMode?: string } = {};
  /** Called when the view closed and the query ended, so the host can drop this driver. */
  onReleased: (() => void) | null = null;

  /** `fresh`: no session file exists yet, so the first send starts the session under `sessionId`. */
  constructor(
    readonly session: ChatSession,
    private readonly sessionId: string,
    private readonly cwd: string,
    private fresh = false,
    /** Claude app chats: the session files the app replaced, oldest first. */
    private readonly priorSessions: string[] = [],
  ) {}

  /** The chat's history before its file's first message, which never changes once found. */
  private earlier: { first: string; items: ChatItem[] } | null = null;

  /**
   * Messages before the first one the SDK returns, which starts at a
   * compaction summary: this file's own history before it, and for a Claude
   * app chat the files the app replaced (`earlierMessages`).
   */
  private async earlierItems(shown: SessionMessage[]): Promise<ChatItem[]> {
    const first = shown[0];
    if (first === undefined || userTextKind(first) !== "summary") return [];
    if (this.earlier?.first === first.uuid) return this.earlier.items;
    const own = await claudeSessionFile(this.sessionId, this.cwd);
    if (own === null) return [];
    const priors = await Promise.all(this.priorSessions.filter((id) => id !== this.sessionId).map((id) => claudeSessionFile(id, this.cwd)));
    const messages = await earlierMessages(
      own,
      priors.filter((file): file is string => file !== null),
      new Set(shown.map((message) => message.uuid)),
    ).catch(() => [] as SessionMessage[]);
    const items = messages.length === 0 ? [] : earlierView(mapClaudeMessages(messages, this.cwd), first.uuid);
    this.earlier = { first: first.uuid, items };
    return items;
  }

  private baseOptions(): Options {
    return {
      cwd: this.cwd,
      pathToClaudeCodeExecutable: claudeExecutable(),
      enableFileCheckpointing: true,
      settingSources: ["user", "project", "local"],
      ...(this.picked.model === undefined ? {} : { model: this.picked.model }),
      ...(this.picked.effort === undefined ? {} : { effort: this.picked.effort as EffortLevel }),
      ...(this.picked.permissionMode === undefined ? {} : { permissionMode: this.picked.permissionMode as ClaudePermissionMode }),
      ...(this.picked.permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    };
  }

  /**
   * AskUserQuestion: its 1–4 questions in one form; Claude Code always offers
   * its own answer ("Other"). The answers go back as the tool's input
   * `answers`, keyed by question text; several choices are joined with ", ",
   * as Claude Code joins them. Unanswered (timeout, Stop), the call is denied.
   */
  private async askUserQuestion(toolUseID: string, input: Record<string, unknown>): Promise<PermissionResult> {
    const questions = askUserQuestions(input);
    const answers = await this.session.askQuestions(
      { id: toolUseID, title: "Claude asks", detail: "", options: [], questions },
      null,
    );
    if (answers === null) return { behavior: "deny", message: "The user did not answer in the bb chat view" };
    return {
      behavior: "allow",
      updatedInput: { ...input, answers: Object.fromEntries(questions.map((question) => [question.id, (answers[question.id] ?? []).join(", ")])) },
    };
  }

  /** Claude Code's permission modes, and this chat's: the one picked here, else the newest message's. */
  async permissions(note: string | null = null): Promise<ChatPermissions> {
    return {
      modes: CLAUDE_PERMISSION_MODES,
      mode: this.picked.permissionMode ?? (await lastClaudePermissionMode(this.sessionId, this.cwd)),
      note,
    };
  }

  /**
   * Switch the permission mode: a running query switches at once; otherwise
   * the next query starts in it. Bypass needs a query started for it, so a
   * query without it ends when idle and the next message starts one.
   */
  async setPermissionMode(mode: string): Promise<ChatPermissions> {
    if (!CLAUDE_PERMISSION_MODES.some((known) => known.id === mode)) throw new Error(`Unknown permission mode ${mode}`);
    this.picked.permissionMode = mode;
    const live = this.live;
    if (live === null) return this.permissions();
    if (mode === "bypassPermissions" && !live.bypass) {
      if (!this.running) this.endQuery();
      return this.permissions(this.running ? "Applies from your next message" : null);
    }
    await live.query.setPermissionMode(mode as ClaudePermissionMode);
    return this.permissions();
  }

  private messages(): Promise<SessionMessage[]> {
    return getSessionMessages(this.sessionId, { dir: this.cwd });
  }

  /** The history the SDK returns; earlier history is kept apart and fetched by page (`earlierPage`). */
  async history(): Promise<ChatItem[]> {
    const messages = await this.messages();
    await this.earlierItems(messages);
    return mapClaudeMessages(messages, this.cwd);
  }

  /** Earlier history's size and prompts, as of the last `history()`; undefined when there is none. */
  earlierSummary(): ChatState["earlier"] {
    const items = this.earlier?.items ?? [];
    return items.length === 0 ? undefined : earlierSummary(items);
  }

  /** A page of earlier history ending before `end`. */
  earlierPage(end: number, limit?: number): { start: number; items: ChatItem[] } {
    return earlierPage(this.earlier?.items ?? [], end, limit);
  }

  /** The models Claude Code offers, and the one this chat runs on. */
  async models(): Promise<ChatModels> {
    const models = await claudeModels(this.cwd, this.live?.query);
    const messages = await this.messages().catch(() => [] as SessionMessage[]);
    // The model of the newest reply, as the session records it (an id such as `claude-opus-5-5`).
    const last = [...messages].reverse().map((m) => (m.type === "assistant" ? (m.message as { model?: unknown })?.model : undefined)).find((m) => typeof m === "string") as string | undefined;
    // The row for that id itself, else a named alias of it; "default" only as the last resort,
    // since it follows whatever Claude Code's default is.
    const row = last === undefined
      ? undefined
      : (models.find((m) => m.id === last) ?? models.find((m) => m.resolved === last && m.id !== "default") ?? models.find((m) => m.resolved === last));
    const current = this.picked.model ?? (last === undefined ? null : (row?.id ?? last));
    return {
      models: models.map(({ resolved: _resolved, ...model }) => model),
      model: current,
      effort: this.picked.effort ?? (await lastClaudeEffort(this.sessionId, this.cwd)),
    };
  }

  /** Start a live query; `extra` carries the resume point, or the id of a fresh session. */
  private start(extra: Partial<Options>): { query: Query; input: PromptQueue; bypass: boolean } {
    const input = new PromptQueue();
    const live = {
      input,
      bypass: this.picked.permissionMode === "bypassPermissions",
      query: query({
        prompt: input,
        options: {
          ...this.baseOptions(),
          ...extra,
          canUseTool: async (toolName, toolInput, { toolUseID }) => {
            // AskUserQuestion goes to the user as its questions, not as a permission to run it.
            if (toolName === "AskUserQuestion") return this.askUserQuestion(toolUseID, toolInput);
            const choice = await this.session.ask(
              {
                id: toolUseID,
                title: `Allow ${toolName}?`,
                detail: clip(JSON.stringify(toolInput, null, 2), 4000),
                options: [
                  { id: "allow", label: "Allow" },
                  { id: "deny", label: "Deny" },
                ],
              },
              "deny",
            );
            return choice === "allow"
              ? { behavior: "allow", updatedInput: toolInput }
              : { behavior: "deny", message: "Denied in the bb chat view" };
          },
        },
      }),
    };
    this.live = live;
    void this.pump(live);
    return live;
  }

  /** Forward the query's messages to open views until it ends. */
  private async pump(live: { query: Query; input: PromptQueue; bypass: boolean }): Promise<void> {
    try {
      for await (const message of live.query) {
        // The CLI is running the session, so a later query resumes it.
        this.fresh = false;
        if (message.type === "assistant") {
          const items = mapClaudeMessages([message as unknown as SessionMessage], this.cwd);
          for (const item of items) if (item.kind === "tool") this.tools.set(item.id, item);
          this.session.upsert(items);
        } else if (message.type === "user") {
          const content = blocks((message as { message?: unknown }).message);
          if (typeof content === "string") continue;
          const updated: ChatItem[] = [];
          for (const block of content) {
            const tool = block.type === "tool_result" ? this.tools.get(String(block.tool_use_id)) : undefined;
            if (tool?.tool) {
              const result = toolResultText(block.content);
              tool.tool.output = outputText(result);
              tool.tool.status = block.is_error === true ? "failed" : "completed";
              if (tool.tool.answers !== undefined) tool.tool.answers = answerQuestions(tool.tool.answers, result);
              updated.push(tool);
            }
          }
          this.session.upsert(updated);
        } else if (message.type === "result") {
          this.running = false;
          this.tools.clear();
          const failed = message.is_error ? String((message as { result?: unknown }).result ?? message.subtype) : null;
          this.session.setStatus(failed === null ? "idle" : "error", failed);
          this.session.reset();
          if (this.closeWhenIdle) this.close();
        }
      }
    } catch (error) {
      this.session.setStatus("error", errorMessage(error));
    } finally {
      if (this.live === live) this.live = null;
      this.running = false;
      // The query ended without a result (it failed or was closed): finish a pending close.
      if (this.closeWhenIdle) this.close();
    }
  }

  async send(text: string, options: SendOptions = NO_SEND_OPTIONS): Promise<void> {
    const model = options.model !== undefined && options.model !== this.picked.model ? options.model : undefined;
    const effort = options.effort !== undefined && options.effort !== this.picked.effort ? options.effort : undefined;
    if (model !== undefined) this.picked.model = model;
    if (effort !== undefined) this.picked.effort = effort;
    // A query started without bypass cannot switch to it: the next one starts with it.
    if (this.live !== null && !this.live.bypass && this.picked.permissionMode === "bypassPermissions" && !this.running) this.endQuery();
    const running = this.live;
    // A new query starts with the picked model and effort; a running one switches.
    const live = running ?? this.start(this.fresh ? { sessionId: this.sessionId } : { resume: this.sessionId });
    if (running !== null) {
      if (model !== undefined) await running.query.setModel(model);
      if (effort !== undefined) await running.query.applyFlagSettings({ effortLevel: effort as EffortLevel });
    }
    this.closeWhenIdle = false;
    this.running = true;
    this.session.setStatus("running");
    this.session.upsert([pendingUserItem(text, attachmentNames(options))]);
    live.input.push(withAttachedFiles(text, options.files), options.images);
  }

  async stop(): Promise<void> {
    this.session.cancelRequests(() => "deny");
    await this.live?.query.interrupt().catch(() => undefined);
  }

  /** The host worker stops: interrupt the running turn and end the query. */
  async shutdown(): Promise<void> {
    this.session.cancelRequests(() => "deny");
    const live = this.live;
    this.live = null;
    if (live === null) return;
    if (this.running) await withTimeout(live.query.interrupt(), 2000, "interrupt timed out").catch(() => undefined);
    live.input.close();
    live.query.close();
  }

  /** The view closed: end the query now, or after the running turn. */
  close(): void {
    if (this.running) {
      this.closeWhenIdle = true;
      return;
    }
    this.closeWhenIdle = false;
    this.endQuery();
    this.onReleased?.();
  }

  /** End the live query; the next send starts another. */
  private endQuery(): void {
    this.live?.input.close();
    this.live = null;
  }

  private assertIdle(): void {
    if (this.running) throw new Error("Wait for the current turn to finish, or stop it, before editing or forking");
  }

  /** Rewind files to their state before `uuid` in a full-chain resume that sends nothing. */
  private async rewindFiles(uuid: string, dryRun: boolean): Promise<{ files: string[]; error: string | null }> {
    const input = new PromptQueue();
    const q = query({ prompt: input, options: { ...this.baseOptions(), resume: this.sessionId } });
    try {
      const result = await withTimeout(q.rewindFiles(uuid, { dryRun }), REWIND_TIMEOUT_MS, "Claude Code did not answer in time");
      return { files: result.filesChanged ?? [], error: result.canRewind ? null : (result.error ?? "Files cannot be rewound") };
    } finally {
      input.close();
      await drainQuery(q, REWIND_TIMEOUT_MS);
    }
  }

  async previewEdit(uuid: string): Promise<EditPreview> {
    this.assertIdle();
    const plan = editPlan(await this.messages(), uuid);
    this.endQuery();
    const { files, error } = await this.rewindFiles(uuid, true).catch((cause: unknown) => ({
      files: [] as string[],
      error: errorMessage(cause),
    }));
    const notes = ["Changes made by shell commands are not undone; only Claude's file tools are tracked."];
    if (error !== null) notes.unshift(`Files cannot be restored: ${error.replace(/\.$/, "")}.`);
    if (plan.first) notes.unshift("Claude Code cannot rewrite the first message in place, so the edit starts a new chat.");
    return { files, note: notes.join(" "), startsNewChat: plan.first };
  }

  /** Rewrite the conversation from `uuid` with `text`; returns the chat that continues. */
  async edit(uuid: string, text: string): Promise<{ id: string; newChat: ClaudeChat | null }> {
    this.assertIdle();
    const plan = editPlan(await this.messages(), uuid);
    this.endQuery();
    // The preview already said when files cannot be restored; the edit goes on without them.
    await this.rewindFiles(uuid, false).catch(() => undefined);
    if (plan.first || plan.kept === null) {
      const created = await startNewClaudeChat(this.cwd, text, { notice: "Started from an edited first message." });
      return { id: created.id, newChat: created.chat };
    }
    this.start({
      resume: this.sessionId,
      resumeSessionAt: plan.kept,
      ...(plan.dropsTurn === null ? {} : { resumeDropsTurn: plan.dropsTurn }),
    });
    // Views drop the edited message and what follows; the new turn appends the edited text.
    this.session.cut(uuid);
    await this.send(text);
    return { id: this.sessionId, newChat: null };
  }

  async fork(itemId: string): Promise<string> {
    this.assertIdle();
    const point = forkPoint(await this.messages(), itemId);
    const { sessionId } = await forkSession(this.sessionId, { dir: this.cwd, upToMessageId: point });
    return sessionId;
  }
}

/**
 * Start a new Claude Code session in `cwd` whose first turn sends `text`. The
 * returned chat drives that turn (status, events, approvals) and keeps its
 * query for later sends.
 */
export async function startNewClaudeChat(
  cwd: string,
  text: string,
  { notice, options = NO_SEND_OPTIONS }: { notice?: string; options?: SendOptions } = {},
): Promise<{ id: string; chat: ClaudeChat }> {
  const id = randomUUID();
  const chat = new ClaudeChat(new ChatSession("claude", id), id, cwd, true);
  if (notice !== undefined) chat.session.upsert([noticeItem(`new-${id}`, notice)]);
  await chat.send(text, options);
  return { id, chat };
}

/** The Claude Code config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
function claudeConfigDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? configured : path.join(homedir(), ".claude");
}

/**
 * A session's file: `projects/<folder>/<id>.jsonl`, where Claude Code names
 * the folder after the session's cwd with every other character than a
 * letter or digit written `-`; any project folder holding the id otherwise.
 */
export async function claudeSessionFile(sessionId: string, cwd: string, root = path.join(claudeConfigDir(), "projects")): Promise<string | null> {
  const named = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  if (existsSync(named)) return named;
  for (const folder of await readdir(root).catch(() => [] as string[])) {
    const file = path.join(root, folder, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * The effort of a session's newest reply. Claude Code records it on each
 * reply as `effort` (observed with Claude Code 2.1.325); the SDK's messages
 * leave it out, so the file's end is read. Null when no reply in that end
 * records one.
 */
export async function lastClaudeEffort(sessionId: string, cwd: string, root?: string): Promise<string | null> {
  const file = await claudeSessionFile(sessionId, cwd, root);
  if (file === null) return null;
  const effort = await newestRecord(file, '"effort"', (record) => (record.type === "assistant" && typeof record.effort === "string" ? record.effort : undefined));
  return effort ?? null;
}

/** The permission mode of a session's newest user message, as Claude Code records it (`permissionMode`). */
export async function lastClaudePermissionMode(sessionId: string, cwd: string, root?: string): Promise<string | null> {
  const file = await claudeSessionFile(sessionId, cwd, root);
  if (file === null) return null;
  const mode = await newestRecord(file, '"permissionMode"', (record) =>
    record.type === "user" && typeof record.permissionMode === "string" ? record.permissionMode : undefined,
  );
  return mode ?? null;
}

/** Claude Code's permission modes, described as the Agent SDK documents them. */
export const CLAUDE_PERMISSION_MODES: PermissionMode[] = [
  { id: "default", label: "Ask", description: "Asks before tools that need approval" },
  { id: "acceptEdits", label: "Accept edits", description: "File edits run without asking; other tools still ask" },
  { id: "plan", label: "Plan", description: "Plans without running tools" },
  { id: "auto", label: "Auto", description: "A classifier approves or denies each call, and asks when it cannot decide" },
  { id: "dontAsk", label: "Don't ask", description: "Runs only pre-approved tools and denies the rest" },
  { id: "bypassPermissions", label: "Bypass", description: "Runs every tool without any check" },
];

/** Usage limits are asked again after this long. */
const QUOTA_TTL_MS = 60_000;
let quotaCache: { at: number; quota: ChatQuota } | null = null;

/**
 * Claude Code's plan usage limits: the 5-hour and weekly windows of the
 * signed-in claude.ai account, from the SDK's usage call (marked experimental
 * in the SDK) on a query started only to ask, which sends no message.
 */
export async function claudeQuota(): Promise<ChatQuota> {
  if (quotaCache !== null && Date.now() - quotaCache.at < QUOTA_TTL_MS) return quotaCache.quota;
  const input = new PromptQueue();
  const probe = query({ prompt: input, options: { cwd: homedir(), pathToClaudeCodeExecutable: claudeExecutable(), settingSources: ["user", "project", "local"] } });
  let usage: Awaited<ReturnType<Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]>>;
  try {
    usage = await withTimeout(probe.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), 30_000, "Claude Code did not report its usage in time");
  } finally {
    input.close();
    probe.close();
  }
  const limits = usage.rate_limits_available ? usage.rate_limits : null;
  const window = (label: string, value: { utilization: number | null; resets_at: string | null } | null | undefined) => {
    if (value == null || value.utilization === null) return [];
    const resets = value.resets_at === null ? Number.NaN : Date.parse(value.resets_at);
    return [{ label, usedPercent: value.utilization, resetsAt: Number.isFinite(resets) ? resets : null }];
  };
  const windows = limits === null ? [] : [...window("5 hours", limits.five_hour), ...window("Week", limits.seven_day)];
  const quota = { windows, note: windows.length > 0 ? null : "Claude Code reports no plan limits for this account" };
  quotaCache = { at: Date.now(), quota };
  return quota;
}

/** AskUserQuestion's input as questions for the view; a question is answered under its text. */
export function askUserQuestions(input: Record<string, unknown>): ChatQuestion[] {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return (Array.isArray(input.questions) ? input.questions : []).flatMap((entry): ChatQuestion[] => {
    if (entry === null || typeof entry !== "object") return [];
    const question = entry as Record<string, unknown>;
    if (text(question.question) === "") return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((option) => {
      if (option === null || typeof option !== "object") return [];
      const fields = option as Record<string, unknown>;
      if (text(fields.label) === "") return [];
      return [{ label: text(fields.label), description: text(fields.description), ...(text(fields.preview) === "" ? {} : { preview: text(fields.preview) }) }];
    });
    return [{ id: text(question.question), header: text(question.header), question: text(question.question), options, multiSelect: question.multiSelect === true, other: true, secret: false }];
  });
}

/**
 * The tool the Claude app gives its sessions to end a turn with a next-step
 * box: `ask` (a question) and `actions` (replies as buttons, `{ label }`). A
 * button sends its label as the user's next message (observed with the
 * Claude app, 2026-12).
 */
export const NEXT_STEP_TOOL = "mcp__ccd_turn__wrap_up";

/** Entries per page of earlier history, and most JSON characters in one page. */
export const EARLIER_PAGE = 60;
const EARLIER_PAGE_BUDGET = 400_000;

/**
 * The page of `items` ending before `end`: at most `limit` entries and
 * `budget` JSON characters, the newest first to go in, and at least one.
 */
export function earlierPage(items: ChatItem[], end: number, limit = EARLIER_PAGE, budget = EARLIER_PAGE_BUDGET): { start: number; items: ChatItem[] } {
  const stop = Math.min(Math.max(end, 0), items.length);
  let start = stop;
  let used = 0;
  while (start > 0 && stop - start < limit) {
    const size = JSON.stringify(items[start - 1]).length;
    if (start < stop && used + size > budget) break;
    used += size;
    start -= 1;
  }
  return { start, items: items.slice(start, stop) };
}

/** The total and the user's prompts of earlier history, for the view. */
export function earlierSummary(items: ChatItem[]): NonNullable<ChatState["earlier"]> {
  return {
    total: items.length,
    prompts: items.flatMap((item, index) =>
      item.kind === "user" ? [{ id: item.id, index, text: (item.text ?? "").slice(0, 300), ...(item.at === undefined ? {} : { at: item.at }) }] : [],
    ),
  };
}

/**
 * Earlier history as the view shows it: read-only, tool calls by their
 * summary alone (no input, output, or diffs), and when over `budget` JSON
 * characters, the newest entries that fit, after a notice of how many are
 * left out. The view fetches it page by page, so no budget applies there.
 */
export function earlierView(items: ChatItem[], firstUuid: string, budget = Number.POSITIVE_INFINITY): ChatItem[] {
  const light = items.map((item): ChatItem => ({
    ...item,
    editable: false,
    earlier: true,
    patches: null,
    tool: item.tool === null ? null : { ...item.tool, input: "", output: null },
  }));
  let used = 0;
  let start = light.length;
  while (start > 0) {
    const size = JSON.stringify(light[start - 1]).length;
    if (used + size > budget) break;
    used += size;
    start -= 1;
  }
  const kept = light.slice(start);
  return [
    ...(start === 0 ? [] : [noticeItem(`earlier-cut-${firstUuid}`, `${start} older ${start === 1 ? "entry" : "entries"} of this chat's earlier sessions ${start === 1 ? "is" : "are"} not shown.`)]),
    ...kept,
    noticeItem(
      `earlier-${firstUuid}`,
      "Messages above are from this chat's earlier sessions: they can be read and copied, not edited or forked from. Tool calls show without their input and output.",
    ),
  ];
}

/** How long Claude Code's model list is reused before it is asked again. */
const MODELS_TTL_MS = 10 * 60_000;
let modelCache: { at: number; models: (ChatModel & { resolved: string | null })[] } | null = null;

function toChatModel(info: ModelInfo): ChatModel & { resolved: string | null } {
  return {
    id: info.value,
    label: info.displayName,
    efforts: info.supportsEffort === false ? [] : (info.supportedEffortLevels ?? []),
    defaultEffort: null,
    resolved: info.resolvedModel ?? null,
  };
}

/**
 * The models Claude Code offers in `cwd`: from a running query when there is
 * one, else from a query started only to ask, which sends no message and so
 * writes no session.
 */
export async function claudeModels(cwd: string, running?: Query): Promise<(ChatModel & { resolved: string | null })[]> {
  if (modelCache !== null && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.models;
  let infos: ModelInfo[];
  if (running !== undefined) {
    infos = await running.supportedModels();
  } else {
    const input = new PromptQueue();
    const probe = query({ prompt: input, options: { cwd, pathToClaudeCodeExecutable: claudeExecutable(), settingSources: ["user", "project", "local"] } });
    try {
      infos = await withTimeout(probe.supportedModels(), 30_000, "Claude Code did not list its models in time");
    } finally {
      input.close();
      probe.close();
    }
  }
  modelCache = { at: Date.now(), models: infos.map(toChatModel) };
  return modelCache.models;
}
