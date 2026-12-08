// Codex's questions that do not wait for an answer: the agent calls
// `request_user_input_async` and goes on; the user answers later with a message
// the Codex app writes as
//   <send_user_message_question_reply>
//   [{"questionItemId":"[\"request_user_input_async\",\"<call id>\",<index>]","question":"…","answer":"…"}]
//   </send_user_message_question_reply>
// (observed in Codex app threads, 2026-09 to 2026-12). The answer is a choice's
// label or the user's own text.

export const ASYNC_QUESTION_TOOL = "request_user_input_async";
const OPEN = "<send_user_message_question_reply>";
const CLOSE = "</send_user_message_question_reply>";

export interface QuestionReply {
  questionItemId: string;
  question: string;
  answer: string;
}

/** The id a reply names one question by: its call and its position in the call. */
export function questionItemId(callId: string, index: number): string {
  return JSON.stringify([ASYNC_QUESTION_TOOL, callId, index]);
}

/** The call a question id belongs to, or null for another kind of id. */
export function callOfQuestion(id: string): string | null {
  try {
    const parts = JSON.parse(id) as unknown;
    return Array.isArray(parts) && parts[0] === ASYNC_QUESTION_TOOL && typeof parts[1] === "string" ? parts[1] : null;
  } catch {
    return null;
  }
}

/** The replies in a message, or null when it is not a question reply. */
export function parseQuestionReply(text: string): QuestionReply[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(OPEN)) return null;
  const body = trimmed.slice(OPEN.length, trimmed.endsWith(CLOSE) ? -CLOSE.length : undefined).trim();
  try {
    const list = JSON.parse(body) as unknown;
    if (!Array.isArray(list)) return null;
    return list.flatMap((entry): QuestionReply[] => {
      if (entry === null || typeof entry !== "object") return [];
      const fields = entry as Record<string, unknown>;
      return typeof fields.questionItemId === "string" && typeof fields.answer === "string"
        ? [{ questionItemId: fields.questionItemId, question: typeof fields.question === "string" ? fields.question : "", answer: fields.answer }]
        : [];
    });
  } catch {
    return null;
  }
}

/** A reply message as the Codex app writes it. */
export function formatQuestionReply(replies: QuestionReply[]): string {
  return `${OPEN}\n${JSON.stringify(replies)}\n${CLOSE}\n`;
}

/** A reply message as people read it: each question, then its answer. */
export function questionReplyText(replies: QuestionReply[]): string {
  return replies.map((reply) => `${reply.question}\n→ ${reply.answer}`).join("\n\n");
}
