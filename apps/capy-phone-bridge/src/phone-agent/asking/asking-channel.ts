export interface AnswerWindow {
  answer: string | null;
  cursor: string;
}

export interface AskingChannel {
  send(threadId: string, text: string, key: string, urgency: 'now' | 'when-free'): Promise<{ messageId: string }>;
  readAnswer(threadId: string, cursor: string, questionId: string, windowMs: number, wake: AbortSignal): Promise<AnswerWindow>;
}
