// Codex chats in the chat view, through `codex app-server` (JSON-RPC over
// stdio, the protocol Codex's own clients use): history, sending, stopping,
// editing in place by reverting the thread, forking, and approvals.
import { ASYNC_QUESTION_TOOL, callOfQuestion, parseQuestionReply, questionItemId, questionReplyText } from "../shared/codex-questions";
import { spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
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
} from "./hub";
import type { ChatItem, ChatModel, ChatModels, ChatPermissions, ChatQuestion, ChatQuota, ChatRequest, EditPreview, PermissionMode } from "../shared/contract";
import { newestRecord } from "./records";
import {
  outputText,
  relativePaths,
  presentCodexWebSearch,
  presentCommand,
  presentFileChange,
  presentNamedTool,
  type ToolPresentation,
} from "./tools";
import { version as pluginVersion } from "../../package.json";
import { errorMessage } from "../shared/text";

type Json = Record<string, unknown>;
const REQUEST_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------- items

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const fileName = (value: string): string => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;

/** A wait's length as people say it: "25 s", "2 min". */
function waitLength(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
}

/**
 * Map one Codex thread item to a chat item; null for items the view does not
 * show. `cwd` is the thread's folder: tool rows name paths inside it relative to it.
 */
function mapCodexItem(item: Json, turnId: string | null, cwd: string | null = null): ChatItem | null {
  const id = text(item.id) || `${turnId ?? "item"}-${text(item.type)}`;
  const time = typeof item.completedAtMs === "number" ? item.completedAtMs : typeof item.startedAtMs === "number" ? item.startedAtMs : undefined;
  const base = { id, turnId, text: null, tool: null, patches: null, editable: false, ...(time === undefined ? {} : { at: time }) } as const;
  const tool = (name: string, view: ToolPresentation, input: unknown, output: unknown, status: unknown): ChatItem => ({
    ...base,
    kind: "tool",
    tool: {
      name,
      ...view,
      summary: relativePaths(view.summary, cwd),
      input: clip(typeof input === "string" ? input : JSON.stringify(input ?? null, null, 2)),
      output: outputText(output),
      status: typeof status === "string" ? status : null,
    },
  });
  switch (item.type) {
    case "userMessage": {
      const content = Array.isArray(item.content) ? (item.content as Json[]) : [];
      const prompt = content.filter((c) => c.type === "text").map((c) => text(c.text)).join("\n");
      const attachments = content.flatMap((c) =>
        c.type === "localImage" ? [fileName(text(c.path))] : c.type === "image" ? ["Image"] : c.type === "mention" ? [text(c.name) || fileName(text(c.path))] : [],
      );
      return { ...base, kind: "user", text: prompt, editable: turnId !== null, ...(attachments.length > 0 ? { attachments } : {}) };
    }
    case "reasoning": {
      const parts = (value: unknown) => (Array.isArray(value) ? value.map(text).filter((t) => t.trim() !== "") : []);
      const summary = parts(item.summary);
      const thought = (summary.length > 0 ? summary : parts(item.content)).join("\n\n");
      return thought === "" ? null : { ...base, kind: "thinking", text: thought };
    }
    case "contextCompaction":
      return noticeItem(id, "Context compacted");
    case "imageView": {
      const file = text(item.path);
      return tool("view image", { icon: "Eye", summary: `Viewed image ${file}`, links: [] }, file, null, "completed");
    }
    case "sleep": {
      const ms = typeof item.durationMs === "number" ? item.durationMs : 0;
      return tool("wait", { icon: "Clock", summary: `Waited ${waitLength(ms)}`, links: [] }, { durationMs: ms }, null, "completed");
    }
    case "agentMessage":
      return text(item.text).trim() === "" ? null : { ...base, kind: "assistant", text: text(item.text) };
    case "commandExecution":
      return tool("command", presentCommand(text(item.command)), item.command, item.aggregatedOutput, item.status);
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? (item.changes as Json[]) : [];
      const paths = changes.map((c) => text(c.path));
      return {
        ...tool("edit files", presentFileChange(paths), paths.join("\n"), null, item.status),
        patches: changes.map((c) => ({ path: text(c.path), diff: text(c.diff) })),
      };
    }
    case "mcpToolCall": {
      const name = `${text(item.server)}.${text(item.tool)}`;
      return tool(name, presentNamedTool(name, item.arguments), item.arguments, item.error ?? item.result, item.status);
    }
    case "dynamicToolCall":
      return tool(text(item.tool), presentNamedTool(text(item.tool), item.arguments), item.arguments, item.contentItems, item.status);
    case "webSearch": {
      const { type: _type, id: _id, ...rest } = item;
      return tool("web search", presentCodexWebSearch(item), rest, null, null);
    }
    default:
      return null;
  }
}

/** The note that ends a turn that did not complete; null for a completed or running one. */
function turnEndNotice(turn: Json, turnId: string | null): ChatItem | null {
  const id = `${turnId ?? "turn"}:end`;
  const at = typeof turn.completedAt === "number" ? { at: turn.completedAt * 1000 } : {};
  if (turn.status === "interrupted") return { ...noticeItem(id, "Interrupted"), ...at };
  if (turn.status !== "failed") return null;
  const message = text((turn.error as Json | null)?.message);
  return { ...noticeItem(id, message === "" ? "The turn failed" : `The turn failed: ${message}`), ...at };
}

export function mapCodexTurns(turns: Json[], cwd: string | null = null): ChatItem[] {
  return turns.flatMap((turn) => {
    const turnId = text(turn.id) || null;
    const started = typeof turn.startedAt === "number" ? turn.startedAt * 1000 : undefined;
    const items = (Array.isArray(turn.items) ? (turn.items as Json[]) : []).flatMap((item) => {
      const mapped = mapCodexItem(item, turnId, cwd);
      if (mapped === null) return [];
      // A user message carries no time of its own: the turn starts with it.
      return mapped.kind === "user" && mapped.at === undefined && started !== undefined ? [{ ...mapped, at: started }] : [mapped];
    });
    const end = turnEndNotice(turn, turnId);
    return end === null ? items : [...items, end];
  });
}

// ---------------------------------------------------------------- app-server

type ServerRequestHandler = (method: string, params: Json) => Promise<unknown>;
type NotificationHandler = (method: string, params: Json) => void;

/** Characters of the app-server's stderr kept for error messages. */
const STDERR_TAIL_CHARS = 4000;
/** How a shell reports a missing command (on Windows `codex` starts through cmd.exe). */
const NOT_FOUND = /is not recognized as an internal or external command|command not found/i;
/** cmd.exe's and POSIX shells' exit codes for a missing command. */
const NOT_FOUND_EXIT_CODES = new Set([9009, 127]);
/** How this plugin introduces itself to `codex app-server`. */
const CLIENT_INFO = { name: "bb-agent-chats", title: null, version: pluginVersion };

/** One shared `codex app-server` child per host worker. */
export class AppServer {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private stderrTail = "";
  /** Whether the current child answered `initialize`. */
  private initialized = false;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly exitListeners = new Set<(message: string) => void>();
  readonly threads = new Map<string, { onNotification: NotificationHandler; onRequest: ServerRequestHandler }>();

  constructor(
    private readonly command = "codex",
    private readonly args = ["app-server"],
  ) {}

  /** Called with the reason whenever a running app-server exits or fails to start; returns the unsubscribe. */
  onExit(listener: (message: string) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  private start(): Promise<void> {
    // A bare name goes through the shell on Windows, which resolves npm's `codex.cmd`.
    const shell = process.platform === "win32" && !path.isAbsolute(this.command);
    const child = spawn(this.command, this.args, { shell, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    this.stderrTail = "";
    this.initialized = false;
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // Writes to a child that already exited fail here; the exit below reports why.
    child.stdin!.on("error", () => undefined);
    readline.createInterface({ input: child.stdout! }).on("line", (line) => this.receive(line));
    child.once("error", (error: NodeJS.ErrnoException) => this.exited(child, error.code === "ENOENT" ? null : error.message));
    // `close` follows the end of stderr, so its tail is complete.
    child.once("close", (code, signal) => this.exited(child, `codex app-server exited (${signal ?? `code ${code}`})`));
    return this.call("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    }).then(() => {
      if (this.child === child) this.initialized = true;
    });
  }

  /** The child is gone: fail what waits on it and tell the open chats. Runs once per child. */
  private exited(child: ChildProcess, reason: string | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = null;
    const tail = this.stderrTail.trim();
    const message =
      reason === null || (!this.initialized && (NOT_FOUND_EXIT_CODES.has(child.exitCode ?? 0) || NOT_FOUND.test(tail)))
        ? "Codex CLI not found on PATH"
        : tail === ""
          ? reason
          : `${reason}: ${clip(tail.split("\n").slice(-5).join("\n"), 1000)}`;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(message));
    }
    this.pending.clear();
    for (const listener of [...this.exitListeners]) listener(message);
  }

  private ensure(): Promise<void> {
    if (this.ready === null) {
      const ready = this.start().catch((error) => {
        if (this.ready === ready) this.ready = null;
        throw error;
      });
      this.ready = ready;
    }
    return this.ready;
  }

  private write(child: ChildProcess | null, message: Json): void {
    // An answer meant for an app-server that exited must not reach its successor.
    if (child === null || child !== this.child) return;
    child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private call(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.child === null) {
        reject(new Error("codex app-server is not running"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server: ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.write(this.child, { id, method, params });
    });
  }

  async request<T = Json>(method: string, params: unknown): Promise<T> {
    await this.ensure();
    return (await this.call(method, params)) as T;
  }

  private receive(line: string): void {
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id === "number" && this.pending.has(id) && message.method === undefined) {
      const entry = this.pending.get(id)!;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      const error = message.error as { message?: string } | undefined;
      if (error) entry.reject(new Error(error.message ?? JSON.stringify(error)));
      else entry.resolve(message.result);
      return;
    }
    const method = typeof message.method === "string" ? message.method : null;
    if (method === null) return;
    const params = (message.params ?? {}) as Json;
    const thread = this.threads.get(text(params.threadId));
    if (id !== undefined) {
      // A request from the server (an approval or a question): answer it.
      const child = this.child;
      const handle = thread?.onRequest ?? (async () => Promise.reject(new Error("No open chat for this thread")));
      handle(method, params).then(
        (result) => this.write(child, { id, result }),
        (error: unknown) => this.write(child, { id, error: { code: -32603, message: errorMessage(error) } }),
      );
      return;
    }
    thread?.onNotification(method, params);
  }

  stop(): void {
    this.child?.stdin?.end();
    this.child?.kill();
  }
}

const appServer = new AppServer();
export const stopCodexAppServer = (): void => appServer.stop();

// ---------------------------------------------------------------- driver

/** A Codex message: its text, then images by their saved paths. */
const userInput = (value: string, images: string[] = []): Json[] => [
  { type: "text", text: value, text_elements: [] },
  ...images.map((file) => ({ type: "localImage", path: file })),
];

/** Codex's permission presets: an approval policy and a sandbox, as `turn/start` takes them. */
const CODEX_PERMISSIONS: (PermissionMode & { approvalPolicy: string; sandboxPolicy: Json; sandbox: string })[] = [
  {
    id: "read-only",
    label: "Read only",
    description: "Reads files; asks before changing anything",
    approvalPolicy: "on-request",
    sandbox: "read-only",
    sandboxPolicy: { type: "readOnly", networkAccess: false },
  },
  {
    id: "workspace",
    label: "Workspace",
    description: "Edits files and runs commands in the chat's folder; asks for anything beyond it",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  },
  {
    id: "full-access",
    label: "Full access",
    description: "Runs anything without asking, with no sandbox",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "dangerFullAccess" },
  },
];

/** The preset of a turn's recorded approval policy and sandbox; null for another combination. */
export function codexPermissionPreset(approvalPolicy: unknown, sandbox: unknown): string | null {
  return CODEX_PERMISSIONS.find((preset) => preset.approvalPolicy === approvalPolicy && preset.sandbox === sandbox)?.id ?? null;
}

/**
 * `item/tool/requestUserInput` questions for the view: each with its id, its
 * choices (none for a question answered in text), `isOther` (the user may
 * type their own answer), and `isSecret` (hidden while typed).
 */
export function codexQuestions(params: Json): ChatQuestion[] {
  return (Array.isArray(params.questions) ? (params.questions as Json[]) : []).flatMap((question): ChatQuestion[] => {
    const id = text(question.id);
    if (id === "") return [];
    const options = (Array.isArray(question.options) ? (question.options as Json[]) : [])
      .map((option) => ({ label: text(option.label), description: text(option.description) }))
      .filter((option) => option.label !== "");
    return [{ id, header: text(question.header), question: text(question.question), options, multiSelect: false, other: question.isOther === true || options.length === 0, secret: question.isSecret === true }];
  });
}

/** One `request_user_input_async` call: its questions (title, choices or none), and when it was made. */
export interface AsyncQuestionCall {
  callId: string;
  at: number | undefined;
  questions: { title: string; options: string[] }[];
}

const asyncCallCache = new Map<string, { mtimeMs: number; size: number; calls: AsyncQuestionCall[] }>();

/** The async question calls in one rollout file, reread only when it changed. */
async function asyncCallsOfFile(file: string): Promise<AsyncQuestionCall[]> {
  const info = await stat(file);
  const cached = asyncCallCache.get(file);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.calls;
  const calls: AsyncQuestionCall[] = [];
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line.includes(ASYNC_QUESTION_TOOL)) continue;
    try {
      const record = JSON.parse(line) as Json;
      const payload = (record.payload ?? {}) as Json;
      if (record.type !== "response_item" || payload.name !== ASYNC_QUESTION_TOOL || typeof payload.call_id !== "string") continue;
      const args = JSON.parse(text(payload.arguments) || "{}") as Json;
      const questions = (Array.isArray(args.questions) ? (args.questions as Json[]) : []).map((question) => ({
        title: text(question.title) || text(question.question),
        options: Array.isArray(question.options) ? (question.options as unknown[]).map((option) => (typeof option === "string" ? option : text((option as Json)?.label))).filter((label) => label !== "") : [],
      }));
      const at = Date.parse(text(record.timestamp));
      calls.push({ callId: payload.call_id, at: Number.isFinite(at) ? at : undefined, questions });
    } catch {
      // A line being written.
    }
  }
  asyncCallCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, calls });
  return calls;
}

/**
 * The thread's async question calls, from its rollout file and the other
 * segments of the thread in the same folder (`rollout-…-<thread id>[_<segment>].jsonl`).
 */
export async function asyncQuestionCalls(rollout: string, threadId: string): Promise<AsyncQuestionCall[]> {
  const file = rollout.replace(/^\\\\\?\\/, "");
  const folder = path.dirname(file);
  const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.includes(threadId) && name.endsWith(".jsonl"));
  const files = names.length > 0 ? names.map((name) => path.join(folder, name)) : [file];
  const calls = (await Promise.all(files.map((entry) => asyncCallsOfFile(entry).catch(() => [])))).flat();
  return [...new Map(calls.map((call) => [call.callId, call])).values()];
}

/**
 * History with the async questions: each call becomes an `asked` item placed
 * by its time, with the answers from the reply messages, which are then not
 * listed on their own. A reply to a call not found reads as its questions and
 * answers, not as raw text, and is not editable.
 */
export function withAsyncQuestions(items: ChatItem[], calls: AsyncQuestionCall[]): ChatItem[] {
  const answers = new Map<string, string>();
  const known = new Set(calls.map((call) => call.callId));
  const kept: ChatItem[] = [];
  for (const item of items) {
    const replies = item.kind === "user" && item.text !== null ? parseQuestionReply(item.text) : null;
    if (replies === null || replies.length === 0) {
      kept.push(item);
      continue;
    }
    for (const reply of replies) answers.set(reply.questionItemId, reply.answer);
    if (replies.every((reply) => known.has(callOfQuestion(reply.questionItemId) ?? ""))) continue;
    kept.push({ ...item, text: questionReplyText(replies), editable: false });
  }
  const result = [...kept];
  for (const call of [...calls].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
    const questions: ChatQuestion[] = call.questions.map((question, index) => ({
      id: questionItemId(call.callId, index),
      header: "",
      question: question.title,
      options: question.options.map((label) => ({ label, description: "" })),
      multiSelect: false,
      other: true,
      secret: false,
    }));
    const given = questions.filter((question) => answers.has(question.id));
    const item: ChatItem = {
      id: `asked-${call.callId}`,
      kind: "asked",
      turnId: null,
      text: null,
      tool: null,
      patches: null,
      editable: false,
      ...(call.at === undefined ? {} : { at: call.at }),
      asked: { questions, answers: given.length > 0 ? Object.fromEntries(given.map((question) => [question.id, answers.get(question.id)!])) : null },
    };
    const index = call.at === undefined ? -1 : result.findIndex((entry) => entry.at !== undefined && entry.at > call.at!);
    if (index === -1) result.push(item);
    else result.splice(index, 0, item);
  }
  return result;
}

/** A usage window's name from its length: "5 hours", "Week", or the length. */
export function windowLabel(minutes: number | null): string {
  if (minutes === null) return "Limit";
  if (minutes === 10_080) return "Week";
  if (minutes % 1440 === 0) return `${minutes / 1440} ${minutes === 1440 ? "day" : "days"}`;
  if (minutes % 60 === 0) return `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
  return `${minutes} min`;
}

/** Usage limits are asked again after this long. */
const QUOTA_TTL_MS = 60_000;
let quotaCache: { at: number; quota: ChatQuota } | null = null;

/** Codex's plan usage limits (`account/rateLimits/read`): the windows its plan has, e.g. 5 hours and a week. */
export async function codexQuota(server: AppServer = appServer): Promise<ChatQuota> {
  if (quotaCache !== null && Date.now() - quotaCache.at < QUOTA_TTL_MS) return quotaCache.quota;
  const { rateLimits } = await server.request<{ rateLimits: Json | null }>("account/rateLimits/read", {});
  const windows = [rateLimits?.primary, rateLimits?.secondary].flatMap((value) => {
    if (value === null || typeof value !== "object") return [];
    const entry = value as Json;
    if (typeof entry.usedPercent !== "number") return [];
    return [
      {
        label: windowLabel(typeof entry.windowDurationMins === "number" ? entry.windowDurationMins : null),
        usedPercent: entry.usedPercent,
        // Codex reports seconds.
        resetsAt: typeof entry.resetsAt === "number" ? entry.resetsAt * 1000 : null,
      },
    ];
  });
  const quota = { windows, note: windows.length > 0 ? null : "Codex reports no plan limits for this account" };
  quotaCache = { at: Date.now(), quota };
  return quota;
}

/** How long Codex's model list is reused before it is asked again. */
const MODELS_TTL_MS = 10 * 60_000;
let modelCache: { at: number; models: ChatModel[] } | null = null;

/** The models Codex offers (`model/list`), its default first. */
export async function codexModels(server: AppServer = appServer): Promise<ChatModel[]> {
  if (modelCache !== null && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.models;
  const { data } = await server.request<{ data: Json[] }>("model/list", {});
  const models = data
    .filter((model) => model.hidden !== true && typeof model.model === "string")
    .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true))
    .map((model) => ({
      id: String(model.model),
      label: text(model.displayName) || String(model.model),
      efforts: (Array.isArray(model.supportedReasoningEfforts) ? (model.supportedReasoningEfforts as Json[]) : []).map((e) => text(e.reasoningEffort)).filter((e) => e !== ""),
      defaultEffort: text(model.defaultReasoningEffort) || null,
    }));
  modelCache = { at: Date.now(), models };
  return models;
}
/** The answer to a request the user can no longer give: decline when offered. */
const declineAnswer = (request: ChatRequest) => (request.options.some((o) => o.id === "decline") ? "decline" : request.options[0]!.id);

export class CodexChat {
  private resumed = false;
  private resuming: Promise<void> | null = null;
  private activeTurnId: string | null = null;
  /** A `turn/start` in flight; sends wait for it so only one turn starts. */
  private starting: Promise<void> | null = null;
  /** The last turn that completed, in case its completion arrives before `turn/start` answers. */
  private completedTurnId: string | null = null;
  private closeWhenIdle = false;
  private disposed = false;
  /** The thread's folder, from its last read; tool rows name paths relative to it. */
  private cwd: string | null = null;
  /** The model and effort the user picked in the view; the thread's own until then. */
  private readonly picked: { model?: string; effort?: string; permissions?: string } = {};
  private readonly live = new Map<string, ChatItem>();
  private readonly handlers: { onNotification: NotificationHandler; onRequest: ServerRequestHandler };
  private readonly stopWatchingExit: () => void;
  /** Called when the view closed and the thread was released, so the host can drop this driver. */
  onReleased: (() => void) | null = null;

  constructor(
    readonly session: ChatSession,
    private readonly threadId: string,
    private readonly server: AppServer = appServer,
  ) {
    // Two drivers for one thread would split its events; the host keeps one per chat.
    if (server.threads.has(threadId)) throw new Error("This Codex chat already has a driver");
    this.handlers = {
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onRequest(method, params),
    };
    server.threads.set(threadId, this.handlers);
    this.stopWatchingExit = server.onExit((message) => this.onServerExit(message));
  }

  /** The app-server exited: the next send resumes the thread on a new one. */
  private onServerExit(message: string): void {
    const closing = this.closeWhenIdle;
    this.resumed = false;
    this.activeTurnId = null;
    this.closeWhenIdle = false;
    this.live.clear();
    this.session.cancelRequests(declineAnswer);
    this.session.setStatus("error", message);
    // The view closed during the turn the exit ended.
    if (closing) this.onReleased?.();
  }

  /** The thread was just started on this app-server, which keeps it loaded: no resume is needed. */
  markStarted(): void {
    this.resumed = true;
  }

  /** Forget this driver; the host calls this once it dropped it. */
  dispose(): void {
    this.disposed = true;
    this.stopWatchingExit();
    if (this.server.threads.get(this.threadId) === this.handlers) this.server.threads.delete(this.threadId);
  }

  async history(): Promise<ChatItem[]> {
    const { thread } = await this.server.request<{ thread: { turns: Json[]; cwd?: unknown; path?: unknown } }>("thread/read", {
      threadId: this.threadId,
      includeTurns: true,
    });
    this.cwd = typeof thread.cwd === "string" ? thread.cwd : this.cwd;
    const items = mapCodexTurns(thread.turns, this.cwd);
    // Questions asked without waiting are only in the rollout files, not in `thread/read`.
    const calls = typeof thread.path === "string" ? await asyncQuestionCalls(thread.path, this.threadId).catch(() => []) : [];
    return withAsyncQuestions(items, calls);
  }

  /** `turn/start` fields of the picked permission preset. */
  private permissionParams(): Json {
    const preset = CODEX_PERMISSIONS.find((candidate) => candidate.id === this.picked.permissions);
    return preset === undefined ? {} : { approvalPolicy: preset.approvalPolicy, sandboxPolicy: preset.sandboxPolicy };
  }

  /**
   * Codex's permission presets, and this thread's: the one picked here, else
   * the preset of its newest turn as the rollout records it (`turn_context`
   * `approval_policy` and `sandbox_policy`, observed with Codex 26.1106).
   */
  async permissions(note: string | null = null): Promise<ChatPermissions> {
    const modes = CODEX_PERMISSIONS.map(({ id, label, description }) => ({ id, label, description }));
    if (this.picked.permissions !== undefined) return { modes, mode: this.picked.permissions, note };
    const { thread } = await this.server.request<{ thread: { path?: unknown } }>("thread/read", { threadId: this.threadId, includeTurns: false });
    const mode =
      typeof thread.path === "string"
        ? await newestRecord(thread.path, '"turn_context"', (record) => {
            if (record.type !== "turn_context") return undefined;
            const payload = (record.payload ?? {}) as Json;
            return codexPermissionPreset(payload.approval_policy, (payload.sandbox_policy as Json | undefined)?.type);
          })
        : undefined;
    return { modes, mode: mode ?? null, note };
  }

  /** Pick a permission preset; it applies from the next turn, which `turn/start` sets up. */
  async setPermissions(mode: string): Promise<ChatPermissions> {
    if (!CODEX_PERMISSIONS.some((preset) => preset.id === mode)) throw new Error(`Unknown permission mode ${mode}`);
    this.picked.permissions = mode;
    return this.permissions("Applies from your next message");
  }

  /** The models Codex offers, and this thread's model and effort. */
  async models(): Promise<ChatModels> {
    const [models, { thread }] = await Promise.all([
      codexModels(this.server),
      this.server.request<{ thread: { model?: unknown; reasoningEffort?: unknown } }>("thread/read", { threadId: this.threadId, includeTurns: false }),
    ]);
    return {
      models,
      model: this.picked.model ?? (typeof thread.model === "string" ? thread.model : null),
      effort: this.picked.effort ?? (typeof thread.reasoningEffort === "string" ? thread.reasoningEffort : null),
    };
  }

  /** Resume the thread once; concurrent calls share the request. */
  private ensureResumed(): Promise<void> {
    if (this.resumed) return Promise.resolve();
    this.resuming ??= this.resume().finally(() => {
      this.resuming = null;
    });
    return this.resuming;
  }

  private async resume(): Promise<void> {
    try {
      await this.server.request("thread/resume", { threadId: this.threadId, excludeTurns: true });
    } catch (error) {
      const message = errorMessage(error);
      throw new Error(
        /already has an active writer/i.test(message)
          ? "This chat is open in another Codex client. Close it there to continue it here."
          : message,
      );
    }
    this.resumed = true;
  }

  async send(value: string, options: SendOptions = NO_SEND_OPTIONS): Promise<void> {
    if (this.disposed) throw new Error("This chat was closed; open it again to continue");
    this.closeWhenIdle = false;
    await this.ensureResumed();
    // A send while a turn starts steers that turn once it has an id.
    while (this.starting !== null) await this.starting.catch(() => undefined);
    if (options.model !== undefined) this.picked.model = options.model;
    if (options.effort !== undefined) this.picked.effort = options.effort;
    this.session.upsert([pendingUserItem(value, attachmentNames(options))]);
    const input = userInput(withAttachedFiles(value, options.files), options.images.map((image) => image.path));
    if (this.activeTurnId !== null) {
      await this.server.request("turn/steer", { threadId: this.threadId, input, expectedTurnId: this.activeTurnId });
      return;
    }
    const starting = this.startTurn(input);
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
      // The view closed while the turn started, and no turn runs (it failed, or already ended).
      if (this.closeWhenIdle && this.activeTurnId === null) this.close();
    }
  }

  private async startTurn(input: Json[]): Promise<void> {
    this.session.setStatus("running");
    try {
      // The picked model and effort apply to this turn and the ones after it.
      const { turn } = await this.server.request<{ turn: { id: string } }>("turn/start", {
        threadId: this.threadId,
        input,
        ...(this.picked.model === undefined ? {} : { model: this.picked.model }),
        ...(this.picked.effort === undefined ? {} : { effort: this.picked.effort }),
        ...this.permissionParams(),
      });
      if (turn.id !== this.completedTurnId) this.activeTurnId = turn.id;
    } catch (error) {
      this.activeTurnId = null;
      this.session.setStatus("error", errorMessage(error));
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.session.cancelRequests(declineAnswer);
    if (this.activeTurnId !== null) {
      await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurnId });
    }
  }

  /** The host worker stops: end the running turn. */
  async shutdown(): Promise<void> {
    await withTimeout(this.stop(), 2000, "interrupt timed out").catch(() => undefined);
  }

  /** The view closed: release the thread now, or once the running turn ends. */
  close(): void {
    if (this.activeTurnId !== null || this.starting !== null) {
      this.closeWhenIdle = true;
      return;
    }
    this.closeWhenIdle = false;
    if (this.resumed) {
      this.resumed = false;
      void this.server.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => undefined);
    }
    this.onReleased?.();
  }

  private assertIdle(): void {
    if (this.activeTurnId !== null || this.starting !== null) {
      throw new Error("Wait for the current turn to finish, or stop it, before editing or forking");
    }
  }

  async previewEdit(): Promise<EditPreview> {
    this.assertIdle();
    return { files: [], note: "Codex does not undo file changes made after this message.", startsNewChat: false };
  }

  /** Rewrite the conversation from the turn of `turnId` with `value`. */
  /** Revert the thread to before `turnId`, whose user message is `messageId`, and send `value` there. */
  async edit(turnId: string, value: string, messageId: string): Promise<void> {
    this.assertIdle();
    await this.ensureResumed();
    await this.server.request("thread/revert", { threadId: this.threadId, beforeTurnId: turnId });
    // Views drop the edited message and what follows; the new turn appends the edited text.
    this.session.cut(messageId);
    await this.send(value);
  }

  /** Fork through the turn of `turnId` (inclusive); returns the new thread id. */
  async fork(turnId: string): Promise<string> {
    this.assertIdle();
    const { thread } = await this.server.request<{ thread: { id: string } }>("thread/fork", {
      threadId: this.threadId,
      lastTurnId: turnId,
      excludeTurns: true,
    });
    return thread.id;
  }

  private onNotification(method: string, params: Json): void {
    const turnId = text(params.turnId) || null;
    if (method === "item/started" || method === "item/completed") {
      const item = mapCodexItem(params.item as Json, turnId, this.cwd);
      if (item === null) return;
      this.live.set(item.id, item);
      this.session.upsert([item]);
    } else if (method === "item/agentMessage/delta") {
      const id = text(params.itemId);
      const item = this.live.get(id) ?? { id, kind: "assistant" as const, turnId, text: "", tool: null, patches: null, editable: false };
      item.text = `${item.text ?? ""}${text(params.delta)}`;
      this.live.set(id, item);
      this.session.upsert([item]);
    } else if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as Json;
      this.completedTurnId = text(turn.id) || null;
      this.activeTurnId = null;
      this.live.clear();
      const failed = turn.status === "failed" ? JSON.stringify(turn.error ?? "Turn failed") : null;
      this.session.setStatus(failed === null ? "idle" : "error", failed);
      this.session.reset();
      if (this.closeWhenIdle) this.close();
    } else if (method === "turn/started") {
      const turn = (params.turn ?? {}) as Json;
      this.activeTurnId = text(turn.id) || this.activeTurnId;
    }
  }

  private async onRequest(method: string, params: Json): Promise<unknown> {
    const requestId = `${method}:${text(params.itemId) || Date.now()}:${text(params.approvalId)}`;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const command = method.includes("commandExecution");
      const decision = await this.session.ask(
        {
          id: requestId,
          title: command ? "Run this command?" : "Apply these file changes?",
          detail: clip(text(params.command) || text(params.reason) || JSON.stringify(params, null, 2), 4000),
          options: [
            { id: "accept", label: "Allow" },
            { id: "acceptForSession", label: "Allow for this chat" },
            { id: "decline", label: "Deny" },
          ],
        },
        "decline",
      );
      return { decision };
    }
    if (method === "item/tool/requestUserInput") {
      const questions = codexQuestions(params);
      if (questions.length === 0) return { answers: {} };
      // Unanswered (timeout, Stop): each question's first choice, or no text.
      const unanswered = Object.fromEntries(questions.map((question) => [question.id, question.options[0] === undefined ? [] : [question.options[0].label]]));
      const answers = await this.session.askQuestions({ id: `${requestId}:input`, title: "Codex asks", detail: "", options: [], questions }, unanswered);
      return { answers: Object.fromEntries(questions.map((question) => [question.id, { answers: answers?.[question.id] ?? [] }])) };
    }
    if (method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
    throw new Error(`${method} is not supported in the bb chat view`);
  }
}

/**
 * Start a new Codex thread in `cwd` whose first turn sends `value`. The thread
 * is tagged as the user's (`threadSource` "user"), like those Codex's own
 * clients start. The returned driver runs that turn and keeps the thread.
 */
export async function startNewCodexChat(
  cwd: string,
  value: string,
  { server = appServer, options = NO_SEND_OPTIONS }: { server?: AppServer; options?: SendOptions } = {},
): Promise<{ id: string; chat: CodexChat }> {
  const { thread } = await server.request<{ thread: { id: string } }>("thread/start", { cwd, threadSource: "user" });
  const chat = new CodexChat(new ChatSession("codex", thread.id), thread.id, server);
  chat.markStarted();
  await chat.send(value, options);
  return { id: thread.id, chat };
}
