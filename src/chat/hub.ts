// Per-chat view state shared by the Claude Code and Codex drivers: status,
// pending approvals, and the numbered events sent to open chat views.
import { parseQuestionReply, questionReplyText } from "../shared/codex-questions";
import type { ChatClient, ChatEvent, ChatItem, ChatRequest, ChatQuestion, QuestionAnswers } from "../shared/contract";

type Emit = (event: ChatEvent) => Promise<void>;

let emit: Emit | null = null;

/** Where chat events go; set from the host entry's signal context. */
export function setChatEmitter(next: Emit): void {
  emit = next;
}

/** An unanswered request is answered with its fallback option after this long. */
const REQUEST_TIMEOUT_MS = 30 * 60_000;

interface PendingRequest {
  request: ChatRequest;
  /** An option id for a request with options; answers, or null when unanswered, for one with questions. */
  resolve: (answer: string | QuestionAnswers | null) => void;
  timer: ReturnType<typeof setTimeout>;
  /** A request with questions: what it settles with on timeout or Stop. */
  unanswered?: QuestionAnswers | null;
}

export class ChatSession {
  seq = 0;
  status: "idle" | "running" | "error" = "idle";
  error: string | null = null;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    readonly client: ChatClient,
    readonly id: string,
  ) {}

  /** Number and send one event; a view that sees a gap reloads. */
  private send(change: Omit<ChatEvent, "client" | "id" | "seq">): void {
    this.seq += 1;
    void emit?.({ client: this.client, id: this.id, seq: this.seq, ...change }).catch(() => undefined);
  }

  /**
   * Entries sent since the last reset: the running turn as views saw it. The
   * stored history can lag behind it (a new Claude Code session's file holds
   * no message until the CLI writes it), so a view that loads meanwhile gets
   * them on top (`withLive`).
   */
  private readonly live = new Map<string, ChatItem>();
  /**
   * The item an in-place edit rewrites the chat from, until the edited turn
   * ends: the stored history still holds the old conversation meanwhile.
   */
  private cutFrom: string | null = null;

  upsert(items: ChatItem[]): void {
    for (const item of items) this.live.set(item.id, item);
    if (items.length > 0) this.send({ upsert: items });
  }

  /**
   * `history` with the running turn's entries: newer versions of the entries
   * it holds, then the ones it does not hold yet. A provisional user message
   * is left out once the history holds it as its last user message.
   */
  withLive(stored: ChatItem[]): ChatItem[] {
    const cut = this.cutFrom === null ? -1 : stored.findIndex((item) => item.id === this.cutFrom);
    const history = cut === -1 ? stored : stored.slice(0, cut);
    if (this.live.size === 0) return history;
    const held = new Set(history.map((item) => item.id));
    const lastUser = [...history].reverse().find((item) => item.kind === "user");
    const added = [...this.live.values()].filter(
      (item) =>
        !held.has(item.id) &&
        !(item.id.startsWith("pending-") && lastUser?.text != null && item.text != null && lastUser.text.startsWith(item.text)),
    );
    return [...history.map((item) => this.live.get(item.id) ?? item), ...added];
  }

  setStatus(status: "idle" | "running" | "error", error: string | null = null): void {
    this.status = status;
    this.error = error;
    this.send({ status, error });
  }

  /** The history changed (a turn ended, an edit, a revert): views reload it. */
  /** The chat goes on in session `id`: views switch to it. */
  moved(id: string): void {
    this.send({ movedTo: id });
  }

  reset(): void {
    this.live.clear();
    this.cutFrom = null;
    this.send({ reset: true });
  }

  /** An in-place edit rewrites the chat from `itemId`: views drop it and what follows. */
  cut(itemId: string): void {
    this.live.clear();
    this.cutFrom = itemId;
    this.send({ cutFrom: itemId });
  }

  requests(): ChatRequest[] {
    return [...this.pending.values()].map((entry) => entry.request);
  }

  /** Ask the user; resolves with the chosen option id, or `fallback` on timeout. */
  ask(request: ChatRequest, fallback: string): Promise<string> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(request.id, fallback), REQUEST_TIMEOUT_MS);
      this.pending.set(request.id, { request, resolve: resolve as PendingRequest["resolve"], timer });
      this.send({ requests: this.requests() });
    });
  }

  /**
   * Ask the user `request.questions`; resolves with their answers, or
   * `unanswered` on timeout or Stop.
   */
  askQuestions(request: ChatRequest & { questions: ChatQuestion[] }, unanswered: QuestionAnswers | null): Promise<QuestionAnswers | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(request.id, unanswered), REQUEST_TIMEOUT_MS);
      this.pending.set(request.id, { request, resolve: resolve as PendingRequest["resolve"], timer, unanswered });
      this.send({ requests: this.requests() });
    });
  }

  /**
   * The user's answers to a request's questions; false when it is no longer
   * pending. Every question needs an answer: one choice (several where it
   * allows them), or text where it takes the user's own.
   */
  answerQuestions(requestId: string, answers: QuestionAnswers): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    const questions = entry.request.questions;
    if (questions === undefined) throw new Error("This request is answered by an option");
    const known = new Set(questions.map((question) => question.id));
    for (const key of Object.keys(answers)) if (!known.has(key)) throw new Error(`"${key}" is not a question of this request`);
    const cleaned: QuestionAnswers = {};
    for (const question of questions) {
      const given = (answers[question.id] ?? []).map((answer) => answer.trim()).filter((answer) => answer !== "");
      if (given.length === 0) throw new Error(`Answer "${question.question}"`);
      if (!question.multiSelect && given.length > 1) throw new Error(`"${question.question}" takes one answer`);
      const labels = new Set(question.options.map((option) => option.label));
      if (!question.other && given.some((answer) => !labels.has(answer))) throw new Error(`"${question.question}" takes one of its choices`);
      cleaned[question.id] = given;
    }
    return this.settle(requestId, cleaned);
  }

  /** The user's answer; false when the request is no longer pending. Unknown options are rejected. */
  answer(requestId: string, optionId: string): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    if (!entry.request.options.some((option) => option.id === optionId)) {
      throw new Error(`"${optionId}" is not an answer to this request`);
    }
    return this.settle(requestId, optionId);
  }

  private settle(requestId: string, answer: string | QuestionAnswers | null): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve(answer);
    this.send({ requests: this.requests() });
    return true;
  }

  /** Answer every pending request with its fallback (the turn was stopped). */
  cancelRequests(fallback: (request: ChatRequest) => string): void {
    for (const entry of [...this.pending.values()]) {
      this.settle(entry.request.id, entry.request.questions === undefined ? fallback(entry.request) : (entry.unanswered ?? null));
    }
  }
}

let pendingItems = 0;

/** A provisional item for a message the user just sent, replaced on reset. */
export function pendingUserItem(sent: string, attachments: string[] = []): ChatItem {
  const replies = parseQuestionReply(sent);
  const text = replies === null || replies.length === 0 ? sent : questionReplyText(replies);
  pendingItems += 1;
  return {
    // The counter keeps two sends in the same millisecond apart.
    id: `pending-${Date.now()}-${pendingItems}`,
    kind: "user",
    turnId: null,
    text,
    tool: null,
    patches: null,
    editable: false,
    at: Date.now(),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/** An image sent with a message, saved on the host. */
export interface SentImage {
  name: string;
  path: string;
  mime: string;
  /** Base64 data, which Claude Code receives inline. */
  data: string;
}

/** What a message is sent with, after the host saved its attachments. */
export interface SendOptions {
  model?: string;
  effort?: string;
  images: SentImage[];
  /** Saved paths of attached files that are not images; the message names them. */
  files: string[];
}

export const NO_SEND_OPTIONS: SendOptions = { images: [], files: [] };

/** The message text with the saved paths of attached files, which the agent reads itself. */
export function withAttachedFiles(text: string, files: string[]): string {
  return files.length === 0 ? text : `${text}\n\nAttached files:\n${files.map((file) => `- ${file}`).join("\n")}`;
}

/** The names a user message shows for what was sent with it. */
export function attachmentNames(options: SendOptions): string[] {
  return [...options.images.map((image) => image.name), ...options.files.map((file) => file.split(/[\\/]/).at(-1) ?? file)];
}

export function noticeItem(id: string, text: string): ChatItem {
  return { id, kind: "notice", turnId: null, text, tool: null, patches: null, editable: false };
}

/** `promise`, or a rejection with `message` when it has not settled within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Bounded text for tool inputs and outputs shown in the view. */
export function clip(text: string, max = 20_000): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}
