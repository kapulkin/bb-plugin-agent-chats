// The chat view: a Claude Code or Codex conversation drawn with bb's building
// blocks, where the user sends messages (with files, on a picked model),
// edits a message in place, forks a branch, and answers approvals. The host
// drives the session; this view keeps a copy of its state current from
// numbered `chat-events`. How each entry reads is in chat-items.tsx.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_SourceCode as SourceCode,
  experimental_useProviders,
  useBbNavigate,
  useRealtime,
  useRpc,
  experimental_copyToClipboard as copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import {
  CHAT_EVENTS,
  chatEventSchema,
  type Attachment,
  type ChatClient,
  type ChatEvent,
  type ChatState,
  type EditPreview,
} from "../shared/contract";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { TooltipProvider } from "@/components/ui/tooltip";
import { IconAction } from "./icon-action";
import { errorMessage } from "../shared/text";
import { resolveFileLink } from "./file-links";
import {
  AgentItem,
  AssistantItem,
  chatRows,
  codePath,
  codeText,
  DateRow,
  ThinkingItem,
  TookRow,
  ToolItem,
  UserItem,
  WorkItem,
} from "./chat-items";
import { choiceToSend, Composer, useChatModels, type ModelChoice } from "./composer";
import { QuotaRings, useQuota } from "./quota";
import { PermissionItems, usePermissions } from "./permissions";
import { AskedItem, NextStepItem, QuestionsCard } from "./questions";
import { useRowWindow, WindowedRows, WINDOW_MIN_ROWS, type WindowRow } from "./virtual-rows";
import type { ChatRow } from "./chat-items";
import type { ChatItem } from "../shared/contract";

export { codePath, codeText } from "./chat-items";

const PROVIDER_ID: Record<ChatClient, string> = { claude: "claude-code", codex: "codex" };
const CLIENT_LABEL: Record<ChatClient, string> = { claude: "Claude Code", codex: "Codex" };

/**
 * Apply one event on top of `state`: `state` itself for an event it already
 * holds, null when a reload is needed (a reset, or a gap ahead of it).
 */
export function applyChatEvent(state: ChatState, event: ChatEvent): ChatState | null {
  if (event.reset) return null;
  if (event.seq <= state.seq) return state;
  if (event.seq !== state.seq + 1) return null;
  let items = state.items;
  if (event.cutFrom !== undefined) {
    const cut = items.findIndex((item) => item.id === event.cutFrom);
    if (cut !== -1) items = items.slice(0, cut);
  }
  if (event.upsert) {
    items = [...items];
    for (const item of event.upsert) {
      const index = items.findIndex((candidate) => candidate.id === item.id);
      if (index === -1) items.push(item);
      else items[index] = item;
    }
  }
  return {
    ...state,
    items,
    status: event.status ?? state.status,
    error: event.error === undefined ? state.error : event.error,
    requests: event.requests ?? state.requests,
    seq: event.seq,
  };
}

/** Confirmation shown before an edit rewinds files or starts a new chat. */
function EditConfirm({ preview, onConfirm, onCancel }: { preview: EditPreview; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div role="alertdialog" className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
      <p className="font-medium">Rewrite the conversation from this message?</p>
      <p className="text-muted-foreground">The messages after it are removed from the conversation.</p>
      {preview.files.length > 0 ? (
        <div>
          <p>These files return to their state before the message:</p>
          <ul className="ml-4 list-disc font-mono text-xs">
            {preview.files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {preview.note === null ? null : <p className="text-muted-foreground">{preview.note}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" onClick={onConfirm}>
          {preview.startsNewChat ? "Start a new chat" : "Rewrite"}
        </Button>
      </div>
    </div>
  );
}

const NO_ITEMS: ChatItem[] = [];

/** Entries asked for per page of earlier history, and most in one request. */
const EARLIER_PAGE = 60;
const EARLIER_MAX = 500;

/** A row's height before it is measured, by what it shows. */
function estimateRow(row: ChatRow): number {
  switch (row.kind) {
    case "date":
      return 20;
    case "took":
      return 16;
    case "work":
      return 32;
    default:
      switch (row.item.kind) {
        case "user":
          return 64;
        case "assistant":
          return 160;
        case "notice":
          return 20;
        case "nextStep":
          return 72;
        case "asked":
          return 140;
        default:
          return 32;
      }
  }
}

/** The user's messages, newest last, to jump to one. */
function PromptList({ prompts, onPick, onClose }: { prompts: { id: string; text: string; at?: number }[]; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <div
      role="menu"
      aria-label="Your messages"
      className="max-h-72 shrink-0 overflow-y-auto rounded-md border border-border bg-card p-1"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      {prompts.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">No messages yet</p> : null}
      {prompts.map((prompt) => (
        <button
          key={prompt.id}
          type="button"
          role="menuitem"
          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent"
          onClick={() => onPick(prompt.id)}
        >
          <span className="min-w-0 flex-1 truncate">{prompt.text.split("\n").find((line) => line.trim() !== "") ?? prompt.text}</span>
          {prompt.at === undefined ? null : (
            <span className="shrink-0 text-xs text-muted-foreground">{new Date(prompt.at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</span>
          )}
        </button>
      ))}
    </div>
  );
}

export function ChatView({
  client,
  id,
  title,
  onBack,
  onOpenChat,
}: {
  client: ChatClient;
  id: string;
  title: string;
  /** Omitted in a side-panel tab, which bb closes with its own tab controls. */
  onBack?: () => void;
  onOpenChat: (client: ChatClient, id: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const provider = experimental_useProviders().providers.find((p) => p.id === PROVIDER_ID[client]) ?? { id: PROVIDER_ID[client] };
  const [state, setState] = useState<ChatState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [choice, setChoice] = useState<ModelChoice>({});
  const models = useChatModels(client, id);
  // The plan's usage limits, read when the header menu opens.
  const { quota, load: loadQuota } = useQuota(client);
  const [voiceActive, setVoiceActive] = useState(false);
  const [pendingEdit, setPendingEdit] = useState<{ messageId: string; text: string; preview: EditPreview } | null>(null);
  const [acting, setActing] = useState(false);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const stateRef = useRef<ChatState | null>(null);
  stateRef.current = state;
  const scroller = useRef<HTMLDivElement | null>(null);
  // Header context menu (right-click, or long press on touch): copy the chat name.
  // A short note in the header after a menu action ("Copied", the new permission mode).
  const [headerNote, setHeaderNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showNote = useCallback((note: string) => {
    setHeaderNote(note);
    if (noteTimer.current !== null) clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setHeaderNote(null), 3000);
  }, []);
  useEffect(() => () => {
    if (noteTimer.current !== null) clearTimeout(noteTimer.current);
  }, []);
  const copyName = async () => {
    if (await copyToClipboard({ text: title })) showNote("Copied");
    else setFailure("Could not copy the chat name");
  };
  const { permissions, load: loadPermissions, set: setPermissionMode } = usePermissions(client, id, showNote, setFailure);

  // Only the latest load applies; events that arrive before it answers wait
  // in `buffered` and apply on top of it.
  const loadRequest = useRef(0);
  const loading = useRef(false);
  const buffered = useRef<ChatEvent[]>([]);

  const load = useCallback(
    (attach = false) => {
      const request = ++loadRequest.current;
      loading.current = true;
      rpc.call("chat_load", { client, id, ...(attach ? { attach } : {}) }).then(
        (loaded) => {
          if (request !== loadRequest.current) return;
          loading.current = false;
          let next: ChatState = loaded;
          let reload = false;
          for (const event of buffered.current.sort((a, b) => a.seq - b.seq)) {
            // Events the load already includes are skipped.
            if (event.seq <= next.seq) continue;
            const applied = applyChatEvent(next, event);
            if (applied === null) {
              reload = true;
              break;
            }
            next = applied;
          }
          buffered.current = [];
          stateRef.current = next;
          setState(next);
          setFailure(null);
          if (reload) load();
        },
        (cause: unknown) => {
          if (request !== loadRequest.current) return;
          loading.current = false;
          buffered.current = [];
          setFailure(errorMessage(cause));
        },
      );
    },
    [rpc, client, id],
  );

  useEffect(() => {
    stateRef.current = null;
    buffered.current = [];
    setState(null);
    load(true);
    return () => {
      // Answers of loads for the chat this view leaves are ignored.
      loadRequest.current += 1;
      void rpc.call("chat_close", { client, id }).catch(() => undefined);
    };
  }, [load, rpc, client, id]);

  useRealtime(CHAT_EVENTS, (payload) => {
    const event = chatEventSchema.safeParse(payload);
    if (!event.success || event.data.client !== client || event.data.id !== id) return;
    // The chat goes on in another session: open that one.
    if (event.data.movedTo !== undefined && event.data.movedTo !== id) {
      onOpenChat(client, event.data.movedTo);
      return;
    }
    if (loading.current) {
      buffered.current.push(event.data);
      return;
    }
    // No state after a failed first load: events do not retry it, which could repeat the failure.
    const base = stateRef.current;
    if (base === null) return;
    const next = applyChatEvent(base, event.data);
    if (next === null) {
      load();
      return;
    }
    if (next === base) return;
    stateRef.current = next;
    setState(next);
  });

  // Earlier history (a Claude app chat's earlier sessions), fetched a page at a
  // time as the reader nears the top: `items` are the entries from `start` to
  // `total`, the newest end of it.
  const [earlierState, setEarlier] = useState<{ total: number; start: number; items: ChatItem[] }>({ total: 0, start: 0, items: [] });
  const earlierTotal = state?.earlier?.total ?? 0;
  // A load with another total starts over from the end, at once: a scroll before any effect runs sees it.
  const earlier = earlierState.total === earlierTotal ? earlierState : { total: earlierTotal, start: earlierTotal, items: NO_ITEMS };
  const earlierRef = useRef(earlier);
  earlierRef.current = earlier;
  const fetchingEarlier = useRef(false);
  /** Distance from the bottom to keep when older entries are added above. */
  const keepFromBottom = useRef<number | null>(null);
  /** An item to scroll to once the page holding it renders. */
  const pendingJump = useRef<string | null>(null);
  /** Fetch the page before the loaded part (reaching back to `until`, when given); resolves to where it starts. */
  const loadOlder = useCallback(
    async (until?: number): Promise<number> => {
      const current = earlierRef.current;
      if (fetchingEarlier.current || current.start <= 0) return current.start;
      fetchingEarlier.current = true;
      const end = current.start;
      const limit = until === undefined ? EARLIER_PAGE : Math.min(EARLIER_MAX, Math.max(EARLIER_PAGE, end - until + 10));
      try {
        const page = await rpc.call("chat_earlier", { client, id, end, limit });
        const element = scroller.current;
        if (pendingJump.current === null && element !== null) keepFromBottom.current = element.scrollHeight - element.scrollTop;
        const next = { ...current, start: page.start, items: [...page.items, ...current.items] };
        earlierRef.current = next;
        setEarlier((latest) => {
          const base = latest.total === current.total ? latest : current;
          return base.start === end ? next : base;
        });
        return page.start;
      } catch (cause) {
        setFailure(errorMessage(cause));
        return end;
      } finally {
        fetchingEarlier.current = false;
      }
    },
    [rpc, client, id],
  );

  // Follow the end of the conversation: a chat opens scrolled to its newest
  // message, and stays there while the user has not scrolled up. Markdown,
  // code, and diffs can grow after the first paint, so size changes re-pin too.
  const followEnd = useRef(true);
  const windowedRef = useRef(false);
  const [atEnd, setAtEnd] = useState(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const pin = () => {
      if (followEnd.current) element.scrollTop = element.scrollHeight;
    };
    pin();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(pin);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [state?.items]);
  const jumpToEnd = () => {
    const element = scroller.current;
    if (element === null) return;
    followEnd.current = true;
    setAtEnd(true);
    element.scrollTop = element.scrollHeight;
  };
  /** Scroll to a loaded item: through the window when the list is windowed, else to its element. */
  const scrollToItem = (itemId: string) => {
    if (rowWindow.offsetOf(itemId) !== null && windowedRef.current) {
      rowWindow.scrollToKey(itemId);
      return;
    }
    const target = Array.from(scroller.current?.querySelectorAll("[data-item-id]") ?? []).find((element) => element.getAttribute("data-item-id") === itemId);
    target?.scrollIntoView?.({ block: "start" });
  };
  const jumpTo = async (itemId: string) => {
    setPromptsOpen(false);
    followEnd.current = false;
    setAtEnd(false);
    const prompt = stateRef.current?.earlier?.prompts.find((candidate) => candidate.id === itemId);
    if (prompt !== undefined && prompt.index < earlierRef.current.start) {
      // Fetch pages back to the prompt, then scroll to it once they render.
      pendingJump.current = itemId;
      let start = earlierRef.current.start;
      for (let tries = 0; start > prompt.index && tries < 20; tries += 1) {
        const reached = await loadOlder(prompt.index);
        if (reached === start) break;
        start = reached;
      }
      return;
    }
    scrollToItem(itemId);
  };

  // `acting` as a ref: a second Enter before the next render must see the first send.
  const actingRef = useRef(false);
  const act = async (work: () => Promise<unknown>) => {
    actingRef.current = true;
    setActing(true);
    try {
      await work();
      setFailure(null);
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      actingRef.current = false;
      setActing(false);
    }
  };

  const running = state?.status === "running";
  /** Send a reply offered as a button (the Claude app's next-step box), as if typed. */
  const sendReply = (text: string) => {
    if (actingRef.current) return;
    followEnd.current = true;
    setAtEnd(true);
    void act(() => rpc.call("chat_send", { client, id, text, ...choiceToSend(choice, models) }));
  };
  const send = () => {
    const text = draft.trim();
    if (text === "" || voiceActive || actingRef.current) return;
    const files = attachments;
    setDraft("");
    setAttachments([]);
    void act(() =>
      rpc.call("chat_send", { client, id, text, ...choiceToSend(choice, models), ...(files.length > 0 ? { attachments: files } : {}) }).catch((cause: unknown) => {
        // The message did not go out: give it back.
        setDraft((current) => (current === "" ? text : current));
        setAttachments((current) => (current.length === 0 ? files : current));
        throw cause;
      }),
    );
  };
  const startEdit = async (messageId: string, text: string) => {
    await act(async () => {
      const preview = await rpc.call("chat_edit_preview", { client, id, messageId });
      setPendingEdit({ messageId, text, preview });
    });
  };
  const confirmEdit = () => {
    const edit = pendingEdit;
    if (edit === null) return;
    setPendingEdit(null);
    void act(async () => {
      const next = await rpc.call("chat_edit", { client, id, messageId: edit.messageId, text: edit.text });
      if (next.id !== id) onOpenChat(next.client, next.id);
    });
  };
  const fork = (messageId: string) =>
    void act(async () => {
      const next = await rpc.call("chat_fork", { client, id, messageId });
      onOpenChat(next.client, next.id);
    });

  const allItems = useMemo(() => (earlier.items.length === 0 ? (state?.items ?? []) : [...earlier.items, ...(state?.items ?? [])]), [earlier.items, state?.items]);
  const rows = useMemo(() => chatRows(allItems, running), [allItems, running]);
  // The next-step box still waiting for a reply: the last one, with no message of the user's after it.
  const openNextStep = useMemo(() => {
    for (let index = allItems.length - 1; index >= 0; index -= 1) {
      const entry = allItems[index]!;
      if (entry.kind === "user") return null;
      if (entry.kind === "nextStep") return entry.id;
    }
    return null;
  }, [allItems]);
  const windowRows = useMemo<WindowRow[]>(() => rows.map((row) => ({ key: row.key, estimate: estimateRow(row) })), [rows]);
  const windowed = rows.length > WINDOW_MIN_ROWS;
  windowedRef.current = windowed;
  const rowWindow = useRowWindow(windowRows, scroller, followEnd);
  const prompts = useMemo(
    () => [
      ...(state?.earlier?.prompts ?? []).map((prompt) => ({ id: prompt.id, text: prompt.text, ...(prompt.at === undefined ? {} : { at: prompt.at }) })),
      ...(state?.items ?? []).filter((item) => item.kind === "user").map((item) => ({ id: item.id, text: item.text ?? "", ...(item.at === undefined ? {} : { at: item.at }) })),
    ],
    [state?.earlier?.prompts, state?.items],
  );
  // After older entries are added above, keep the reader where they were; then any pending jump.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    if (keepFromBottom.current !== null) {
      element.scrollTop = element.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = null;
    }
    const target = pendingJump.current;
    if (target !== null) {
      pendingJump.current = null;
      scrollToItem(target);
    }
    // Too little to scroll: fetch more until the view fills or history ends.
    if (element.clientHeight > 0 && element.scrollHeight <= element.clientHeight + 40 && earlierRef.current.start > 0) void loadOlder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [earlier.items]);
  const renderRow = (row: ChatRow) => {
          if (row.kind === "date") return <DateRow key={row.key} label={row.label} />;
          if (row.kind === "took") return <TookRow key={row.key} ms={row.ms} />;
          if (row.kind === "work") return <WorkItem key={row.key} items={row.items} live={row.live} />;
          const item = row.item;
          switch (item.kind) {
            case "user":
              return (
                <UserItem
                  key={item.id}
                  item={item}
                  client={client}
                  busy={busy}
                  onEdit={(text) => startEdit(item.id, text)}
                  onFork={() => fork(item.id)}
                  onError={setFailure}
                />
              );
            case "tool":
              return <ToolItem key={item.id} item={item} />;
            case "thinking":
              return <ThinkingItem key={item.id} item={item} />;
            case "agent":
              return <AgentItem key={item.id} item={item} />;
            case "notice":
              return (
                <p key={item.id} className="text-center text-xs text-muted-foreground">
                  {item.text}
                </p>
              );
            case "asked":
              // Codex takes the reply while its turn runs (into that turn), as the Codex app sends it.
              return <AskedItem key={item.id} item={item} busy={acting} onReply={sendReply} />;
            case "nextStep":
              return <NextStepItem key={item.id} item={item} active={item.id === openNextStep && !busy} onPick={sendReply} />;
            default:
              return <AssistantItem key={item.id} item={item} busy={busy} onFork={() => fork(item.id)} onError={setFailure} />;
          }
  };

  const lastRow = rows.at(-1);
  // While a turn runs and nothing of it shows yet, the agent is thinking.
  const thinking = running && !(lastRow?.kind === "work" && lastRow.live) && lastRow?.kind !== "date";
  const busy = running || acting;

  return (
    <TooltipProvider
      delayDuration={300}
      // Tooltips hold no controls: closing one as the pointer leaves lets the next button's open at once.
      disableHoverableContent
    >
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden">
      <ContextMenu
        onOpenChange={(open) => {
          if (open) {
            loadQuota();
            loadPermissions();
          }
        }}
      >
        <ContextMenuTrigger asChild>
      <div className="flex shrink-0 items-center gap-2" aria-label="Chat header">
        {onBack === undefined ? null : (
          <Button variant="ghost" size="icon" className="size-7" aria-label="Back to chats" onClick={onBack}>
            <Icon name="ArrowLeft" className="size-4" />
          </Button>
        )}
        <ProviderIcon providerKind="agent" provider={provider} fallback="Bot" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={`${CLIENT_LABEL[client]} · ${id}`}>
          {title}
        </span>
        <span className="shrink-0 truncate text-xs text-muted-foreground">{headerNote ?? state?.status ?? "loading"}</span>
        <IconAction
          icon="ListView"
          label="Your messages"
          hint="Jump to one of your messages"
          className="size-7 text-muted-foreground hover:text-foreground"
          iconClassName="size-4"
          onClick={() => setPromptsOpen(!promptsOpen)}
        />
      </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <QuotaRings quota={quota} clientLabel={CLIENT_LABEL[client]} />
          <ContextMenuSeparator />
          <PermissionItems permissions={permissions} onPick={setPermissionMode} />
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void copyName()}>
            <Icon name="Copy" className="size-4" />
            Copy chat name
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {promptsOpen ? <PromptList prompts={prompts} onPick={jumpTo} onClose={() => setPromptsOpen(false)} /> : null}

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller}
        onClickCapture={(event) => {
          // Local file links in messages open in bb's file preview, not as app routes.
          const anchor = (event.target as HTMLElement).closest?.("a");
          const href = anchor?.getAttribute("href");
          if (!anchor || href == null || state === null) return;
          const file = resolveFileLink(href, state.cwd);
          if (file === null) return;
          event.preventDefault();
          event.stopPropagation();
          const opened =
            state.hostId != null &&
            navigate.experimental_openFilePreview({
              target: { kind: "host", hostId: state.hostId, path: file.path },
              location: file.line === null ? null : { kind: "line", line: file.line, column: null },
            });
          if (!opened) setFailure(`Could not open ${file.path}`);
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          followEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
          setAtEnd(followEnd.current);
          rowWindow.onScroll();
          // Within a screen of the top: fetch the page before.
          if (element.scrollTop < Math.max(element.clientHeight, 400) && earlierRef.current.start > 0) void loadOlder();
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 [overflow-anchor:none]">
        {state === null ? <p className="text-sm text-muted-foreground">Loading conversation…</p> : null}
        {state === null ? null : windowed ? (
          <div>
            <WindowedRows rows={windowRows} window={rowWindow} render={(index) => renderRow(rows[index]!)} />
          </div>
        ) : (
          <div className="space-y-3">{rows.map((row) => renderRow(row))}</div>
        )}
        {thinking ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Icon name="Spinner" className="size-3.5 animate-spin" />
            Thinking…
          </p>
        ) : null}
        {state?.requests.map((request) =>
          request.questions !== undefined ? (
            <QuestionsCard
              key={request.id}
              request={{ ...request, questions: request.questions }}
              busy={acting}
              onSubmit={(answers) => void act(() => rpc.call("chat_answer", { client, id, requestId: request.id, answers }))}
            />
          ) : (
          <div key={request.id} role="alertdialog" className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
            <p className="font-medium">{request.title}</p>
            <SourceCode content={codeText(request.detail)} path={codePath(request.id, "request.txt")} overflow="wrap" />
            <div className="flex flex-wrap justify-end gap-2">
              {request.options.map((option) => (
                <Button
                  key={option.id}
                  size="sm"
                  variant={option.id === "deny" || option.id === "decline" ? "ghost" : "default"}
                  onClick={() => void act(() => rpc.call("chat_answer", { client, id, requestId: request.id, optionId: option.id }))}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>
          ),
        )}
        {pendingEdit === null ? null : (
          <EditConfirm preview={pendingEdit.preview} onConfirm={confirmEdit} onCancel={() => setPendingEdit(null)} />
        )}
      </div>
      {atEnd || state === null ? null : (
        <Button
          variant="secondary"
          size="icon"
          className="absolute bottom-2 right-3 size-8 rounded-full shadow-md"
          aria-label="Jump to latest"
          onClick={jumpToEnd}
        >
          <Icon name="ArrowDown" className="size-4" />
        </Button>
      )}
      </div>

      {failure ?? state?.error ? (
        <p role="alert" className="shrink-0 text-xs text-destructive">
          {failure ?? state?.error}
        </p>
      ) : null}
      <Composer
        client={client}
        draft={draft}
        onDraftChange={setDraft}
        onVoiceActiveChange={setVoiceActive}
        onSend={send}
        sendDisabled={acting}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        models={models}
        choice={choice}
        onChoiceChange={setChoice}
        {...(running ? { onStop: () => void act(() => rpc.call("chat_stop", { client, id })) } : {})}
      />
    </div>
    </TooltipProvider>
  );
}

/**
 * A new chat's view: an empty conversation whose first message starts the
 * chat in the project's folder. Then the view continues as that chat's view
 * (`onStarted`). A chat without a project is started in the desktop app.
 */
export function NewChatView({
  client,
  cwd,
  project,
  onBack,
  onStarted,
}: {
  client: ChatClient;
  cwd: string;
  project: string;
  onBack?: () => void;
  onStarted: (client: ChatClient, id: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const provider = experimental_useProviders().providers.find((p) => p.id === PROVIDER_ID[client]) ?? { id: PROVIDER_ID[client] };
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [choice, setChoice] = useState<ModelChoice>({});
  const models = useChatModels(client, undefined);
  const [voiceActive, setVoiceActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A ref: a second Enter before the next render must see the first send.
  const startingRef = useRef(false);
  const start = () => {
    const text = draft.trim();
    if (text === "" || voiceActive || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setFailure(null);
    rpc.call("chat_new", { client, cwd, text, ...choiceToSend(choice, models), ...(attachments.length > 0 ? { attachments } : {}) }).then(
      (created) => onStarted(created.client, created.id),
      (cause: unknown) => {
        startingRef.current = false;
        setStarting(false);
        setFailure(errorMessage(cause));
      },
    );
  };
  return (
    <TooltipProvider delayDuration={300} disableHoverableContent>
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden">
      <div className="flex shrink-0 items-center gap-2" aria-label="Chat header">
        {onBack === undefined ? null : (
          <Button variant="ghost" size="icon" className="size-7" aria-label="Back to chats" onClick={onBack}>
            <Icon name="ArrowLeft" className="size-4" />
          </Button>
        )}
        <ProviderIcon providerKind="agent" provider={provider} fallback="Bot" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={cwd}>
          New {CLIENT_LABEL[client]} chat in {project}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{starting ? "starting" : "new"}</span>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 text-center">
        <p className="max-w-sm text-sm text-muted-foreground">
          {starting
            ? `Starting the chat in ${CLIENT_LABEL[client]}…`
            : `Your first message starts the chat in ${cwd}.`}
        </p>
      </div>
      {failure === null ? null : (
        <p role="alert" className="shrink-0 text-xs text-destructive">
          {failure}
        </p>
      )}
      <Composer
        client={client}
        draft={draft}
        onDraftChange={setDraft}
        onVoiceActiveChange={setVoiceActive}
        onSend={start}
        sendDisabled={starting}
        placeholder={`Start a ${CLIENT_LABEL[client]} chat`}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        models={models}
        choice={choice}
        onChoiceChange={setChoice}
      />
    </div>
    </TooltipProvider>
  );
}
