import type { ToastCategory } from './app-events.ts';

export interface NotificationOffer {
  id: string;
  title: string;
  body: string;
  sessionId?: string;
  attention?: true;
  background?: ToastCategory | 'activity';
}
