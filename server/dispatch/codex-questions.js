import { questionAnswerKey } from "../../shared/dispatch/question-tools.ts";
import { badRequest } from "./hub-util.js";

const nonempty = value => typeof value === "string" && !!value.trim();
const optionsOf = options => Array.isArray(options) ? options.filter(option => nonempty(option?.label)) : [];

export function codexQuestion(method, params) {
  if (method === "item/tool/requestUserInput") {
    const questions = params.questions;
    if (!Array.isArray(questions) || !questions.length ||
        questions.some(q => !nonempty(q?.id) || !nonempty(q.question)) ||
        new Set(questions.map(q => q.id)).size !== questions.length) return null;
    return {
      tool: "requestUserInput",
      input: { questions: questions.map(q => ({
        question: q.question, header: q.header, options: optionsOf(q.options), isSecret: q.isSecret === true,
      })) },
      result: (behavior, answers) => ({
        answers: behavior === "deny" ? {} : Object.fromEntries(questions.map((q, i) =>
          [q.id, { answers: [answerAt(answers, i)] }])),
      }),
    };
  }
  if (method !== "mcpServer/elicitation/request" || params.mode !== "form" || !nonempty(params.message)) return null;
  const schema = params.requestedSchema;
  if (schema?.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties) ||
      (schema.required !== undefined && !Array.isArray(schema.required))) return null;
  const fields = Object.entries(schema.properties);
  // Only plain text and string choices fit the question card. URL and other form schemas stay canceled.
  if (!fields.length || fields.some(([, f]) => !f || f.type !== "string" ||
      Object.keys(f).some(key => !["type", "title", "description", "enum", "default", "minLength", "maxLength"].includes(key)) ||
      (f.enum !== undefined && (!Array.isArray(f.enum) || !f.enum.length || !f.enum.every(nonempty))))) return null;
  return {
    tool: "mcpElicitation",
    input: { questions: fields.map(([key, f], i) => ({
      header: f.title || key,
      question: [i === 0 && params.message, f.description || f.title || key].filter(Boolean).join("\n"),
      options: (f.enum ?? []).map(label => ({ label })),
    })) },
    result: (behavior, answers) => {
      if (behavior === "deny") return { action: "decline", content: null, _meta: null };
      const content = Object.fromEntries(fields.map(([key, f], i) => {
        const value = answerAt(answers, i, { optional: !schema.required?.includes(key) });
        if (value !== null && ((f.enum && !f.enum.includes(value)) ||
            [...value].length < (f.minLength ?? 0) || [...value].length > (f.maxLength ?? Infinity))) {
          throw badRequest("질문의 조건에 맞는 답을 입력해 주세요");
        }
        return [key, value];
      }).filter(([, value]) => value !== null));
      return { action: "accept", content, _meta: null };
    },
  };
}

function answerAt(answers, index, { optional = false } = {}) {
  const key = questionAnswerKey(index);
  const value = answers && Object.hasOwn(answers, key) ? answers[key] : null;
  if (nonempty(value) && value.length <= 2000) return value.trim();
  if (optional && !value) return null;
  throw badRequest("질문에 답을 입력해 주세요");
}
