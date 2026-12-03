const QUESTION_TOOLS = new Set(["AskUserQuestion", "ask_user", "askUserQuestion", "requestUserInput", "mcpElicitation"]);

export const isQuestionTool = (tool: string): boolean => QUESTION_TOOLS.has(tool);
export const questionAnswerKey = (index: number): string => `question:${index}`;
