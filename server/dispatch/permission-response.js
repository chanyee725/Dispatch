// The control_response body for a Claude permission prompt (#1052). For AskUserQuestion, `answers`
// ({ "<question text>": "<label>, <label>" }) rides in updatedInput so the tool returns the person's
// choices instead of asking again. Pure, so it runs under `node --test`.

import { isQuestionTool, questionAnswerKey } from "../../shared/dispatch/question-tools.ts";

/** Answers keyed by a question text of this prompt, values as trimmed strings; null when none fit. */
export function cleanAnswers(input, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const entries = (Array.isArray(input?.questions) ? input.questions : []).flatMap((q, i) => {
    if (typeof q?.question !== "string") return [];
    const a = Object.hasOwn(answers, questionAnswerKey(i)) ? answers[questionAnswerKey(i)] : Object.hasOwn(answers, q.question) ? answers[q.question] : null;
    return typeof a === "string" && a.trim() ? [[q.question, a.trim().slice(0, 2000)]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : null;
}

/** `req`: { tool, input, suggestions }. Returns the `response` object of a control_response. */
export function permissionResponse(req, behavior, { always = false, answers = null } = {}) {
  if (behavior !== "allow") return { behavior: "deny", message: "사용자가 Dispatch에서 거부했어요" };
  const picked = isQuestionTool(req.tool) ? cleanAnswers(req.input, answers) : null;
  return {
    behavior: "allow",
    updatedInput: picked ? { ...req.input, answers: picked } : req.input,
    ...(always && req.suggestions?.length ? { updatedPermissions: req.suggestions } : {}),
  };
}
