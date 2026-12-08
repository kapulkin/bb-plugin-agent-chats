// Questions an agent asks during a turn (Claude Code's AskUserQuestion, Codex's
// user input), answered in one form: one question at a time when there are
// several, choices as radio buttons or checkboxes, and a text box for the
// user's own answer ("Other").
import { useState } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import type { ChatItem, ChatQuestion, ChatRequest, QuestionAnswers } from "../shared/contract";
import { formatQuestionReply } from "../shared/codex-questions";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** The label of the choice that stands for the user's own answer. */
const OTHER = "Other";

interface Draft {
  /** Chosen choice labels. */
  picked: string[];
  /** The user's own answer is chosen (always, for a question without choices). */
  own: boolean;
  text: string;
}

const emptyDraft = (question: ChatQuestion): Draft => ({ picked: [], own: question.options.length === 0, text: "" });

/** A question's answer from its draft: the chosen labels, then the typed text; empty while unanswered. */
export function draftAnswer(question: ChatQuestion, draft: Draft): string[] {
  const typed = draft.own && draft.text.trim() !== "" ? [draft.text.trim()] : [];
  if (!question.multiSelect) return typed.length > 0 ? typed : draft.picked.slice(0, 1);
  return [...draft.picked, ...typed];
}

export function QuestionsCard({
  request,
  busy,
  onSubmit,
}: {
  request: ChatRequest & { questions: ChatQuestion[] };
  busy: boolean;
  onSubmit: (answers: QuestionAnswers) => void;
}) {
  const { questions } = request;
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const draftOf = (question: ChatQuestion) => drafts[question.id] ?? emptyDraft(question);
  const answered = (question: ChatQuestion) => draftAnswer(question, draftOf(question)).length > 0;
  const update = (question: ChatQuestion, change: (draft: Draft) => Draft) =>
    setDrafts((current) => ({ ...current, [question.id]: change(current[question.id] ?? emptyDraft(question)) }));
  const question = questions[Math.min(index, questions.length - 1)]!;
  const draft = draftOf(question);
  const last = index >= questions.length - 1;
  const ready = questions.every(answered);

  const pick = (label: string) =>
    update(question, (current) =>
      question.multiSelect
        ? { ...current, picked: current.picked.includes(label) ? current.picked.filter((picked) => picked !== label) : [...current.picked, label] }
        : { ...current, picked: [label], own: false },
    );
  const pickOwn = () => update(question, (current) => (question.multiSelect ? { ...current, own: !current.own } : { ...current, picked: [], own: true }));
  const preview = question.options.find((option) => draft.picked.at(-1) === option.label)?.preview;
  const submit = () => onSubmit(Object.fromEntries(questions.map((entry) => [entry.id, draftAnswer(entry, draftOf(entry))])));

  return (
    <div role="alertdialog" aria-label={request.title} className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
      <div className="flex items-center gap-2">
        <Icon name="MessageCircleQuestion" fallback="HelpCircle" className="size-4 shrink-0 text-muted-foreground" />
        <p className="font-medium">{request.title}</p>
        {questions.length > 1 ? <span className="ml-auto text-xs text-muted-foreground">{`${index + 1} of ${questions.length}`}</span> : null}
      </div>
      {questions.length > 1 ? (
        <div role="tablist" aria-label="Questions" className="flex flex-wrap gap-1">
          {questions.map((entry, position) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={position === index}
              className={cn(
                "flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs",
                position === index ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-accent",
              )}
              onClick={() => setIndex(position)}
            >
              {answered(entry) ? <Icon name="Check" className="size-3" /> : null}
              {entry.header || `Question ${position + 1}`}
            </button>
          ))}
        </div>
      ) : question.header ? (
        <span className="inline-block rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{question.header}</span>
      ) : null}
      <p>{question.question}</p>
      {question.options.length > 0 ? (
        <div role={question.multiSelect ? "group" : "radiogroup"} aria-label={question.question} className="space-y-1">
          {question.options.map((option) => (
            <Choice
              key={option.label}
              multi={question.multiSelect}
              checked={draft.picked.includes(option.label)}
              label={option.label}
              description={option.description}
              onPick={() => pick(option.label)}
            />
          ))}
          {question.other ? (
            <Choice multi={question.multiSelect} checked={draft.own} label={OTHER} description="Type your own answer" onPick={pickOwn} />
          ) : null}
        </div>
      ) : null}
      {draft.own ? (
        <input
          aria-label="Your answer"
          type={question.secret ? "password" : "text"}
          autoComplete="off"
          className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
          placeholder="Your answer"
          value={draft.text}
          onChange={(event) => {
            const text = event.currentTarget.value;
            update(question, (current) => ({ ...current, text }));
          }}
        />
      ) : null}
      {preview === undefined ? null : (
        <div className="max-h-64 overflow-auto rounded-md border border-border bg-background p-2" aria-label="Preview">
          <Markdown content={preview} />
        </div>
      )}
      <div className="flex justify-end gap-2">
        {questions.length > 1 && index > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => setIndex(index - 1)}>
            Back
          </Button>
        ) : null}
        {last ? (
          <Button size="sm" disabled={!ready || busy} onClick={submit}>
            Submit answers
          </Button>
        ) : (
          <Button size="sm" variant={answered(question) ? "default" : "secondary"} onClick={() => setIndex(index + 1)}>
            Next
          </Button>
        )}
      </div>
    </div>
  );
}

/** One choice: a radio button, or a checkbox where several may be chosen, with its description under it. */
function Choice({ multi, checked, label, description, onPick }: { multi: boolean; checked: boolean; label: string; description: string; onPick: () => void }) {
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={checked}
      className={cn(
        "flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left",
        checked ? "border-primary bg-primary/10" : "border-border hover:bg-accent",
      )}
      onClick={onPick}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center border",
          multi ? "rounded" : "rounded-full",
          checked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground",
        )}
      >
        {checked ? <Icon name="Check" className="size-3" /> : null}
      </span>
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        {description === "" ? null : <span className="block text-xs text-muted-foreground">{description}</span>}
      </span>
    </button>
  );
}

/**
 * The Claude app's next-step box: the question and its replies as buttons,
 * while it waits for a reply (`active`); a pressed button sends its label as
 * the user's message, and typing in the message box answers it too. Answered
 * or passed boxes show as a line with the replies that were offered.
 */
export function NextStepItem({ item, active, onPick }: { item: ChatItem; active: boolean; onPick: (label: string) => void }) {
  const actions = item.actions ?? [];
  if (!active) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-item-id={item.id}>
        <Icon name="CornerDownRight" fallback="ArrowRight" className="size-3 shrink-0" />
        <span className="min-w-0 truncate">
          {item.text}
          {actions.length > 0 ? ` · ${actions.join(" / ")}` : ""}
        </span>
      </p>
    );
  }
  return (
    <div role="group" aria-label="Next step" data-item-id={item.id} className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
      {item.text ? <p>{item.text}</p> : null}
      <div className="flex flex-wrap gap-2">
        {actions.map((label, index) => (
          <Button key={label} size="sm" variant={index === 0 ? "default" : "secondary"} onClick={() => onPick(label)}>
            {label}
          </Button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">Or type a different reply below.</p>
    </div>
  );
}

/**
 * Questions Codex asked without waiting (`request_user_input_async`): with
 * the answers given, or, while unanswered, the form; submitting sends the
 * reply message as the Codex app writes it.
 */
export function AskedItem({ item, busy, onReply }: { item: ChatItem; busy: boolean; onReply: (message: string) => void }) {
  const asked = item.asked!;
  if (asked.answers !== null) {
    const answers = asked.answers;
    return (
      <div data-item-id={item.id} className="space-y-1.5 rounded-lg border border-border p-3 text-sm">
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Icon name="MessageCircleQuestion" fallback="HelpCircle" className="size-3.5" />
          Codex asked
        </p>
        <dl className="space-y-1.5" aria-label="Questions and answers">
          {asked.questions.map((question) => (
            <div key={question.id}>
              <dt className="text-muted-foreground">{question.question}</dt>
              <dd className="font-medium">{answers[question.id] ?? "No answer"}</dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }
  return (
    <div data-item-id={item.id}>
      <QuestionsCard
        request={{ id: item.id, title: "Codex asks", detail: "", options: [], questions: asked.questions }}
        busy={busy}
        onSubmit={(answers) =>
          onReply(
            formatQuestionReply(
              asked.questions.map((question) => ({ questionItemId: question.id, question: question.question, answer: (answers[question.id] ?? []).join(", ") })),
            ),
          )
        }
      />
    </div>
  );
}
