// How a chat's items read in the chat view: the user's messages and the
// agent's replies with their actions, tool calls grouped into one folded row
// per run of work, thinking, date separators, and how long each turn took.
import { useState } from "react";
import type { ReactNode } from "react";
import {
  Markdown,
  UrlLink,
  experimental_Diff as Diff,
  experimental_SourceCode as SourceCode,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
  experimental_copyToClipboard as copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import type { ChatClient, ChatItem } from "../shared/contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { IconAction } from "./icon-action";
import { useLongPress } from "./long-press";

/**
 * Text for bb's code viewer. It counts lines in two places and fails with
 * "Line doesnt exist" when they disagree, which happens on a lone CR or the
 * Unicode line separators, so every line break becomes LF.
 */
export function codeText(value: string): string {
  return value.replace(/\r\n?|[\u2028\u2029\u0085]/g, "\n");
}

/**
 * A distinct file name per block: bb's code viewer shares rendered results
 * between viewers of the same file, so equal names mixed different contents.
 */
export function codePath(owner: string, name: string): string {
  return `${owner.replace(/[^A-Za-z0-9_-]/g, "_")}/${name}`;
}

// ---------------------------------------------------------------- rows

/** One row of the conversation as the view lays it out. */
export type ChatRow =
  | { kind: "date"; key: string; label: string }
  | { kind: "item"; key: string; item: ChatItem }
  /** Consecutive tool calls and thinking, folded into one row; `live` while its turn runs. */
  | { kind: "work"; key: string; items: ChatItem[]; live: boolean }
  /** How long the turn above took, from the user's message to its last entry. */
  | { kind: "took"; key: string; ms: number };

const isWork = (item: ChatItem) => item.kind === "tool" || item.kind === "thinking";
const dayOf = (ms: number) => new Date(ms).toDateString();

/** "Today", "Yesterday", or the date. */
export function dayLabel(ms: number, now = Date.now()): string {
  const day = dayOf(ms);
  if (day === dayOf(now)) return "Today";
  if (day === dayOf(now - 86_400_000)) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

/** A length of time as people say it: "45 s", "4 min 12 s", "1 h 5 min". */
export function spanLabel(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** Turns shorter than this get no "Took" line. */
const TOOK_MIN_MS = 5_000;

/**
 * Lay out `items`: a date separator where the day changes, runs of two or
 * more tool calls and thoughts folded into one row, and after each finished
 * turn how long it took. While `running`, the last run is live.
 */
export function chatRows(items: ChatItem[], running: boolean, now = Date.now()): ChatRow[] {
  const rows: ChatRow[] = [];
  let day: string | null = null;
  let work: ChatItem[] = [];
  let turnStart: number | null = null;
  let turnEnd: number | null = null;
  const flushWork = (live: boolean) => {
    if (work.length === 1 && !live) rows.push({ kind: "item", key: work[0]!.id, item: work[0]! });
    else if (work.length > 0) rows.push({ kind: "work", key: `work:${work[0]!.id}`, items: work, live });
    work = [];
  };
  const endTurn = (key: string) => {
    if (turnStart !== null && turnEnd !== null && turnEnd - turnStart >= TOOK_MIN_MS) rows.push({ kind: "took", key: `took:${key}`, ms: turnEnd - turnStart });
  };
  for (const item of items) {
    if (item.kind === "user") {
      flushWork(false);
      endTurn(item.id);
      turnStart = item.at ?? null;
      turnEnd = null;
    }
    if (item.at !== undefined) {
      if (dayOf(item.at) !== day) {
        flushWork(false);
        day = dayOf(item.at);
        rows.push({ kind: "date", key: `date:${item.id}`, label: dayLabel(item.at, now) });
      }
      if (item.kind !== "user") turnEnd = item.at;
    }
    if (isWork(item)) {
      work.push(item);
      continue;
    }
    flushWork(false);
    rows.push({ kind: "item", key: item.id, item });
  }
  flushWork(running);
  if (!running) endTurn("end");
  return rows;
}

// ---------------------------------------------------------------- shared parts

const timeTitle = (item: ChatItem) => (item.at === undefined ? undefined : new Date(item.at).toLocaleString());

/** Copy `text`; reports whether it worked. */
async function copy(text: string, onDone: (message: string | null) => void) {
  onDone((await copyToClipboard({ text })) ? null : "Could not copy the message");
}

/** A message's actions as a menu under it, for touch screens (long press) and right-click. */
function MessageMenu({ label, actions, onClose }: { label: string; actions: { icon: string; label: string; disabled?: boolean; run: () => void }[]; onClose: () => void }) {
  return (
    <div
      role="menu"
      aria-label={label}
      className="mt-1 flex flex-col gap-0.5 rounded-md border border-border bg-card p-1"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      {actions.map((action) => (
        <Button
          key={action.label}
          role="menuitem"
          variant="ghost"
          className="h-10 justify-start gap-2"
          disabled={action.disabled}
          onClick={() => {
            onClose();
            action.run();
          }}
        >
          <Icon name={action.icon} className="size-4" />
          {action.label}
        </Button>
      ))}
      <Button role="menuitem" variant="ghost" className="h-10 justify-start gap-2 text-muted-foreground" onClick={onClose}>
        <Icon name="X" className="size-4" />
        Cancel
      </Button>
    </div>
  );
}

/** What an in-place edit does for each client, shown in the Edit button's tooltip. */
const EDIT_HINT: Record<ChatClient, string> = {
  claude: "Rewrite the chat from this message: later messages are replaced, and file changes made after it are undone.",
  codex: "Rewrite the chat from this message: later messages are replaced. Codex does not undo file changes.",
};
const FORK_HINT = "Start a new chat with the conversation up to this message. This chat stays unchanged.";
const FORK_REPLY_HINT = "Start a new chat with the conversation through this reply's turn. This chat stays unchanged.";

/** Sizes of a message's action buttons; their hints are long, so the tooltip is narrower. */
const MESSAGE_ACTION = { className: "size-6", iconClassName: "size-3.5", tooltipClassName: "max-w-64" };

/** Messages longer than this many lines, or characters, are folded until opened. */
const FOLD_LINES = 12;
const FOLD_CHARS = 1200;

export function isLongText(text: string): boolean {
  return text.length > FOLD_CHARS || text.split("\n").length > FOLD_LINES;
}

// ---------------------------------------------------------------- items

export function UserItem({
  item,
  client,
  busy,
  onEdit,
  onFork,
  onError,
}: {
  item: ChatItem;
  client: ChatClient;
  busy: boolean;
  onEdit: (text: string) => Promise<void>;
  onFork: () => void;
  onError: (message: string | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text ?? "");
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(() => setMenu(true));
  const text = item.text ?? "";
  const long = isLongText(text);
  if (editing) {
    return (
      <div className="ml-8 space-y-2 rounded-lg border border-border bg-card p-2">
        <VoiceInputTextarea
          value={draft}
          onValueChange={setDraft}
          aria-label="Edited message"
          className="min-h-20 w-full resize-y bg-transparent text-sm outline-none"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={busy || draft.trim() === ""}
            onClick={() => {
              void onEdit(draft.trim()).then(() => setEditing(false));
            }}
          >
            Save and resend
          </Button>
        </div>
      </div>
    );
  }
  const actions = [
    ...(item.editable
      ? [
          { icon: "Edit", label: "Edit message", disabled: busy, run: () => setEditing(true) },
          { icon: "Fork", label: "Fork from here", disabled: busy, run: onFork },
        ]
      : []),
    { icon: "Copy", label: "Copy message", run: () => void copy(text, onError) },
  ];
  return (
    <div className="ml-8" data-item-id={item.id}>
      <div className="group/msg flex select-text items-start justify-end gap-1 [-webkit-touch-callout:none]" {...longPress.handlers}>
        <span className="mt-1 hidden shrink-0 gap-0.5 group-hover/msg:flex">
          {item.editable ? (
            <>
              <IconAction icon="Edit" label="Edit message" hint={EDIT_HINT[client]} disabled={busy} {...MESSAGE_ACTION} onClick={() => setEditing(true)} />
              <IconAction icon="Fork" label="Fork from here" hint={FORK_HINT} disabled={busy} {...MESSAGE_ACTION} onClick={onFork} />
            </>
          ) : null}
          <IconAction icon="Copy" label="Copy message" hint="Copy the text of this message" {...MESSAGE_ACTION} onClick={() => void copy(text, onError)} />
        </span>
        <div className="min-w-0 rounded-lg bg-accent px-3 py-2 text-sm" title={timeTitle(item)}>
          <div className={cn(long && !open && "max-h-64 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]")}>
            <Markdown content={text} />
          </div>
          {long ? (
            <button type="button" className="mt-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)}>
              {open ? "Show less" : "Show more"}
            </button>
          ) : null}
          {item.attachments !== undefined && item.attachments.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {item.attachments.map((name, index) => (
                <span key={`${name}-${index}`} className="flex items-center gap-1 rounded bg-card px-1.5 py-0.5 text-xs text-muted-foreground">
                  <Icon name="Paperclip" className="size-3" />
                  {name}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {menu ? <MessageMenu label="Message actions" actions={actions} onClose={() => setMenu(false)} /> : null}
    </div>
  );
}

export function AssistantItem({
  item,
  busy,
  onFork,
  onError,
}: {
  item: ChatItem;
  busy: boolean;
  onFork: () => void;
  onError: (message: string | null) => void;
}) {
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(() => setMenu(true));
  const text = item.text ?? "";
  return (
    <div data-item-id={item.id}>
      <div className="group/reply relative text-sm [-webkit-touch-callout:none]" title={timeTitle(item)} {...longPress.handlers}>
        <Markdown content={text} />
        <span className="absolute -top-1 right-0 hidden gap-0.5 rounded-md bg-background group-hover/reply:flex">
          <IconAction icon="Copy" label="Copy reply" hint="Copy the text of this reply" {...MESSAGE_ACTION} onClick={() => void copy(text, onError)} />
          {item.earlier === true ? null : (
            <IconAction icon="Fork" label="Fork from this reply" hint={FORK_REPLY_HINT} disabled={busy} {...MESSAGE_ACTION} onClick={onFork} />
          )}
        </span>
      </div>
      {menu ? (
        <MessageMenu
          label="Reply actions"
          actions={[
            { icon: "Copy", label: "Copy reply", run: () => void copy(text, onError) },
            ...(item.earlier === true ? [] : [{ icon: "Fork", label: "Fork from this reply", disabled: busy, run: onFork }]),
          ]}
          onClose={() => setMenu(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * A `<details>` whose body renders only while open. A closed `<details>`
 * still mounts its body, and bb's code and diff blocks measure their place in
 * the scroller as they mount, which forces a layout each: a run of folded
 * tool calls cost seconds on a phone before (measured, 2026-11-25).
 */
export function LazyDetails({ summary, className, children }: { summary: (open: boolean) => ReactNode; className?: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={className} open={open}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          setOpen(!open);
        }}
        className="list-none"
      >
        {summary(open)}
      </summary>
      {open ? children() : null}
    </details>
  );
}

/** A folded row with an icon and a label, opening to its body. */
function Fold({ icon, label, spin = false, trailing, children, title }: { icon: string; label: ReactNode; spin?: boolean; trailing?: ReactNode; children: () => ReactNode; title?: string }) {
  return (
    <LazyDetails
      className="text-sm"
      summary={() => (
        <span
          className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={title}
        >
          <Icon name={icon} fallback="Toolbox" className={cn("size-3.5 shrink-0", spin && "animate-spin")} />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {trailing}
        </span>
      )}
    >
      {() => <div className="ml-5 mt-1 space-y-1 border-l border-border pl-3">{children()}</div>}
    </LazyDetails>
  );
}

/** Text another agent or the client put in the user's place: folded under its label, never edited. */
export function AgentItem({ item }: { item: ChatItem }) {
  return (
    <Fold icon="Bot" label={item.label ?? "Message from another agent"} title={timeTitle(item)}>
      {() => <Markdown content={item.text ?? ""} />}
    </Fold>
  );
}

/** The agent's thinking, folded, with its first line as the label. */
export function ThinkingItem({ item }: { item: ChatItem }) {
  const first = (item.text ?? "").replace(/[*_#`]/g, "").split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return (
    <Fold icon="Brain" label={first === "" ? "Thinking" : `Thinking: ${first}`} title={timeTitle(item)}>
      {() => (
        <div className="text-muted-foreground">
          <Markdown content={item.text ?? ""} />
        </div>
      )}
    </Fold>
  );
}

const isFailed = (item: ChatItem) => item.tool?.status === "failed" || item.tool?.status === "declined";
const isRunning = (item: ChatItem) => item.tool?.status === "inProgress" || item.tool?.status === "running";

/** A tool call: one readable line, expanding to its links, output, diffs, and a subagent's report. */
export function ToolItem({ item }: { item: ChatItem }) {
  const tool = item.tool!;
  return (
    <div>
      <Fold
        icon={tool.icon}
        label={tool.summary}
        title={[tool.summary, timeTitle(item)].filter(Boolean).join("\n")}
        trailing={
          <>
            {tool.report === undefined ? null : <span className="shrink-0 text-xs">report</span>}
            {isFailed(item) ? <Icon name="AlertCircle" className="size-3.5 shrink-0 text-destructive" aria-label={tool.status ?? undefined} /> : null}
            {isRunning(item) ? <span className="shrink-0 text-xs">running…</span> : null}
          </>
        }
      >
        {() => (
          <>
        {tool.report === undefined ? null : (
          <div className="rounded-md bg-accent/50 p-2">
            <p className="mb-1 text-xs font-medium text-muted-foreground">Subagent report</p>
            <Markdown content={tool.report} />
          </div>
        )}
        {tool.links.length > 0 ? (
          <ul className="space-y-0.5">
            {tool.links.slice(0, 10).map((link) => (
              <li key={link.url} className="flex min-w-0 items-center gap-1.5">
                <Icon name="ExternalLink" className="size-3 shrink-0 text-muted-foreground" />
                <UrlLink href={link.url} className="truncate">
                  {link.title}
                </UrlLink>
              </li>
            ))}
          </ul>
        ) : null}
        {item.patches?.map((patch) => (
          <Diff key={patch.path} patch={codeText(patch.diff)} path={patch.path} />
        ))}
        {tool.answers !== undefined || tool.output === null || tool.output.trim() === "" ? null : (
          <SourceCode content={codeText(tool.output)} path={codePath(item.id, "output.txt")} overflow="wrap" />
        )}
        {tool.input === "" ? null : (
          <LazyDetails summary={() => <span className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">Raw input · {tool.name}</span>}>
            {() => <SourceCode content={codeText(tool.input)} path={codePath(item.id, "input.json")} overflow="wrap" />}
          </LazyDetails>
        )}
          </>
        )}
      </Fold>
      {tool.answers !== undefined && tool.answers.length > 0 ? (
        <dl className="ml-5 mt-1 space-y-1.5 border-l border-border pl-3 text-sm" aria-label="Questions and answers">
          {tool.answers.map((entry, index) => (
            <div key={index}>
              <dt className="text-muted-foreground">{entry.question}</dt>
              <dd className="font-medium">{entry.answer ?? (isRunning(item) ? "Waiting for an answer…" : "No answer")}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

/** A run of tool calls and thinking, folded into one row: what it did and how long it took. */
export function WorkItem({ items, live }: { items: ChatItem[]; live: boolean }) {
  const tools = items.filter((item) => item.kind === "tool");
  const thoughts = items.length - tools.length;
  const times = items.map((item) => item.at).filter((at): at is number => at !== undefined);
  const took = times.length > 1 ? Math.max(...times) - Math.min(...times) : 0;
  const failed = tools.filter(isFailed).length;
  const latest = [...items].reverse().find((item) => item.kind === "tool");
  const counted = [
    tools.length > 0 ? `${tools.length} ${tools.length === 1 ? "tool call" : "tool calls"}` : null,
    thoughts > 0 ? `${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const label = live ? (latest?.tool?.summary ?? "Thinking…") : `${counted}${took >= 1000 ? ` · ${spanLabel(took)}` : ""}`;
  return (
    <Fold
      icon={live ? "Spinner" : "Toolbox"}
      spin={live}
      label={label}
      title={counted}
      trailing={
        <>
          {live ? <span className="shrink-0 text-xs">{counted}</span> : null}
          {failed > 0 ? <Icon name="AlertCircle" className="size-3.5 shrink-0 text-destructive" aria-label={`${failed} failed`} /> : null}
        </>
      }
    >
      {() => items.map((item) => (item.kind === "thinking" ? <ThinkingItem key={item.id} item={item} /> : <ToolItem key={item.id} item={item} />))}
    </Fold>
  );
}

export function DateRow({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="separator" aria-label={label}>
      <span className="h-px flex-1 bg-border" />
      {label}
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export function TookRow({ ms }: { ms: number }) {
  return <p className="text-xs text-muted-foreground">Took {spanLabel(ms)}</p>;
}
