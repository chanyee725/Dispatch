import type { ToastCategory } from './app-events.ts';

export interface NotificationOffer {
  id: string;
  title: string;
  body: string;
  sessionId?: string;
  question?: true;
  requestId?: string;
  attention?: true;
  background?: ToastCategory | 'activity';
}
