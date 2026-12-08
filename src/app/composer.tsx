// The chat view's message box: Enter sends and Shift+Enter breaks the line;
// on touch screens Enter breaks the line and the Send button sends, and the
// composer is one line until it is focused.
// Files can be attached (the paperclip, or pasting an image), and the model
// and effort the next message runs on can be picked.
import { useEffect, useRef, useState } from "react";
import { experimental_VoiceInputTextarea as VoiceInputTextarea, useRpc } from "@get-bb/plugin-sdk/app";
import { ATTACHMENT_MAX_BASE64, type Attachment, type ChatClient, type ChatModels } from "../shared/contract";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { IconAction } from "./icon-action";
import { errorMessage } from "../shared/text";

const CLIENT_LABEL: Record<ChatClient, string> = { claude: "Claude Code", codex: "Codex" };
/** Whether the primary pointer is a finger (a phone or tablet), where Enter adds a line instead of sending. */
export function touchScreen(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

/** Attachments per message, as the contract allows. */
const MAX_ATTACHMENTS = 10;

/** A file as base64, which the host saves and hands to the agent. */
export function readAttachment(file: File): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      const data = url.slice(url.indexOf(",") + 1);
      if (data.length > ATTACHMENT_MAX_BASE64) reject(new Error(`${file.name} is too large to attach (7.5 MB at most)`));
      else resolve({ name: file.name || "pasted image.png", mime: file.type, data });
    };
    reader.readAsDataURL(file);
  });
}

/** The model and effort picked in the view; undefined keeps the chat's own. */
export interface ModelChoice {
  model?: string;
  effort?: string;
}

/**
 * The client's models and the chat's current one (`id` omitted for a new
 * chat). Loads once per chat; a failure leaves the pickers out.
 */
export function useChatModels(client: ChatClient, id: string | undefined): ChatModels | null {
  const rpc = useRpc<typeof rpcContract>();
  const [models, setModels] = useState<ChatModels | null>(null);
  useEffect(() => {
    let current = true;
    setModels(null);
    rpc.call("chat_models", id === undefined ? { client } : { client, id }).then(
      (loaded) => {
        if (current) setModels(loaded);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [rpc, client, id]);
  return models;
}

/** The send fields for `choice`: only what differs from the chat's own model and effort. */
export function choiceToSend(choice: ModelChoice, models: ChatModels | null): ModelChoice {
  return {
    ...(choice.model !== undefined && choice.model !== models?.model ? { model: choice.model } : {}),
    ...(choice.effort !== undefined && choice.effort !== models?.effort ? { effort: choice.effort } : {}),
  };
}

/**
 * One picker for the model and effort of the next message: a button naming
 * both, opening a panel with the models listed one per line and, below them,
 * the selected model's efforts in a row. Picking a model keeps the panel open
 * for its effort and drops an effort picked for another model; picking an
 * effort closes it, as do Escape and a click outside.
 */
export function ModelPicker({
  models,
  choice,
  onChoiceChange,
}: {
  models: ChatModels | null;
  choice: ModelChoice;
  onChoiceChange: (choice: ModelChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  if (models === null || models.models.length === 0) return null;
  const model = choice.model ?? models.model;
  const known = models.models.find((m) => m.id === model);
  const efforts = known?.efforts ?? [];
  // The chat's own effort holds only for the chat's own model.
  const ownEffort = choice.model === undefined || choice.model === models.model ? models.effort : null;
  const effort = choice.effort ?? ownEffort ?? known?.defaultEffort ?? null;
  const shownEffort = effort !== null && efforts.includes(effort) ? effort : null;
  const label = `${known?.label ?? model ?? "Default model"}${shownEffort === null ? "" : ` · ${shownEffort}`}`;
  return (
    <div ref={box} className="relative min-w-0">
      <button
        type="button"
        aria-label="Model and effort"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        className="flex h-7 max-w-56 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 truncate">{label}</span>
        <Icon name="ChevronDown" className="size-3 shrink-0" />
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Model and effort"
          className="absolute bottom-full left-0 z-20 mb-1 w-64 max-w-[80vw] rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
          onKeyDown={(event) => {
            if (event.key === "Escape") setOpen(false);
          }}
        >
          <div role="radiogroup" aria-label="Model" className="max-h-64 overflow-y-auto">
            {known === undefined && model !== null ? (
              <PickerRow label={model} checked onPick={() => undefined} />
            ) : null}
            {models.models.map((option) => (
              <PickerRow
                key={option.id}
                label={option.label}
                checked={option.id === model}
                onPick={() => onChoiceChange(option.id === models.model ? {} : { model: option.id })}
              />
            ))}
          </div>
          {efforts.length === 0 ? null : (
            <div className="mt-1 border-t border-border pt-1">
              <p className="px-2 pb-1 text-xs text-muted-foreground">Effort</p>
              <div role="radiogroup" aria-label="Effort" className="flex flex-wrap gap-1 px-1 pb-1">
                {efforts.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={option === shownEffort}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-xs",
                      option === shownEffort ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-accent",
                    )}
                    onClick={() => {
                      onChoiceChange({ ...choice, effort: option });
                      setOpen(false);
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function PickerRow({ label, checked, onPick }: { label: string; checked: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent"
      onClick={onPick}
    >
      <Icon name="Check" className={cn("size-3.5 shrink-0", checked ? "opacity-100" : "opacity-0")} />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}

export function Composer({
  client,
  draft,
  onDraftChange,
  onVoiceActiveChange,
  onSend,
  sendDisabled,
  onStop,
  placeholder,
  attachments,
  onAttachmentsChange,
  models,
  choice,
  onChoiceChange,
}: {
  client: ChatClient;
  draft: string;
  onDraftChange: (value: string) => void;
  onVoiceActiveChange: (active: boolean) => void;
  onSend: () => void;
  sendDisabled: boolean;
  /** Present while a turn runs. */
  onStop?: () => void;
  placeholder?: string;
  attachments: Attachment[];
  onAttachmentsChange: (attachments: Attachment[]) => void;
  models: ChatModels | null;
  choice: ModelChoice;
  onChoiceChange: (choice: ModelChoice) => void;
}) {
  const picker = useRef<HTMLInputElement | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // On a phone the composer is one line until it is focused, leaving the screen to the conversation.
  const [focused, setFocused] = useState(false);
  const collapsed = touchScreen() && !focused;
  const add = (files: File[]) => {
    if (files.length === 0) return;
    const room = MAX_ATTACHMENTS - attachments.length;
    if (files.length > room) setProblem(`At most ${MAX_ATTACHMENTS} files per message`);
    Promise.all(files.slice(0, Math.max(room, 0)).map(readAttachment)).then(
      (read) => {
        onAttachmentsChange([...attachments, ...read]);
        if (files.length <= room) setProblem(null);
      },
      (cause: unknown) => setProblem(errorMessage(cause)),
    );
  };
  return (
    <div
      className={cn("shrink-0 space-y-1 rounded-lg border border-border bg-card", collapsed ? "p-1" : "p-2")}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        // Focus moving to another control of the composer (Send, the model picker) keeps it open.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
      onPaste={(event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
        if (files.length === 0) return;
        event.preventDefault();
        add(files);
      }}
    >
      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1" aria-label="Attachments">
          {attachments.map((attachment, index) => (
            <span key={`${attachment.name}-${index}`} className="flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 text-xs">
              <Icon name="Paperclip" className="size-3" />
              {attachment.name}
              <button
                type="button"
                aria-label={`Remove ${attachment.name}`}
                className="text-muted-foreground hover:text-foreground"
                onClick={() => onAttachmentsChange(attachments.filter((_, i) => i !== index))}
              >
                <Icon name="X" className="size-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      {/* One wrapping row: the message box first (always the same element, so focus stays), then the
          controls. Expanded, the box takes the whole first line and the controls share the second;
          collapsed (a phone, box not focused), the box is one line beside the Send button. */}
      <div className="flex flex-wrap items-end gap-1">
        {/* bb wraps the textarea in its own box; this one gives that box the row's free width. */}
        <div className={cn("min-w-0", collapsed ? "flex-1" : "basis-full")}>
          <VoiceInputTextarea
            value={draft}
            onValueChange={onDraftChange}
            onVoiceInputActiveChange={onVoiceActiveChange}
            aria-label="Message"
            placeholder={placeholder ?? `Message ${CLIENT_LABEL[client]}`}
            className={cn(
              "w-full resize-none bg-transparent text-sm outline-none",
              collapsed ? "h-8 max-h-8 min-h-0 overflow-hidden py-1.5" : "max-h-48 min-h-10",
            )}
            onKeyDown={(event) => {
              // On touch screens Enter breaks the line and the Send button sends; an IME's Enter confirms its text.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !touchScreen()) {
                event.preventDefault();
                onSend();
              }
            }}
          />
        </div>
        {collapsed ? null : (
          <>
            <IconAction
              icon="Paperclip"
              label="Attach files"
              hint="Images go to the model as images; other files by their saved path"
              className="size-8 text-muted-foreground hover:text-foreground"
              iconClassName="size-4"
              disabled={attachments.length >= MAX_ATTACHMENTS}
              onClick={() => picker.current?.click()}
            />
            <ModelPicker models={models} choice={choice} onChoiceChange={onChoiceChange} />
            <span className="flex-1" />
          </>
        )}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Files to attach"
          onChange={(event) => {
            add(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          }}
        />
        {onStop === undefined ? null : (
          <Button variant="ghost" size="icon" className={cn("size-8 shrink-0")} aria-label="Stop" onClick={onStop}>
            <Icon name="Square" className="size-4" />
          </Button>
        )}
        <Button size="icon" className="size-8 shrink-0" aria-label="Send" disabled={draft.trim() === "" || sendDisabled} onClick={onSend}>
          <Icon name="ArrowUp" className="size-4" />
        </Button>
      </div>
    </div>
  );
}
