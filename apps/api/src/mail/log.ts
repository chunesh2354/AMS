import { randomUUID } from 'node:crypto';
import { checkMessage, type MailMessage, type MailTransport, type SentMail } from './transport';

export type LoggedMail = MailMessage & { id: string; at: Date };

/**
 * The development and test transport: keeps every message in `sent` and, when given a writer, prints one line per
 * message (recipient and subject, never the body). Nothing is sent anywhere.
 */
export class LogTransport implements MailTransport {
  readonly name = 'log' as const;
  readonly sent: LoggedMail[] = [];
  constructor(private readonly out: ((line: string) => void) | null = null) {}

  async send(message: MailMessage): Promise<SentMail> {
    checkMessage(message);
    const id = `log-${randomUUID()}`;
    this.sent.push({ ...message, id, at: new Date() });
    this.out?.(`[mail:log] ${id} to ${message.to}: ${message.subject}`);
    return { id };
  }
}
