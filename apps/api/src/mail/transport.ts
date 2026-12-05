/** One email. `text` is required (every client reads it); `html` is the optional rich part. */
export type MailMessage = { to: string; subject: string; text: string; html?: string };
export type SentMail = { id: string };

/**
 * Where mail goes. 'log' records messages in memory (dev and tests; nothing leaves the machine); 'ses' sends through
 * Amazon SES. See docs/email.md for the settings that choose one.
 */
export interface MailTransport {
  readonly name: 'log' | 'ses';
  send(message: MailMessage): Promise<SentMail>;
}

const MAX_SUBJECT = 200;
/** A bare address: one @, no spaces or angle brackets. */
export const isEmailAddress = (v: string) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v);

/** Refuses a message no transport should try: a bad address, an empty or over-long subject (or one with a newline), no body. */
export function checkMessage(m: MailMessage) {
  if (!isEmailAddress(m.to)) throw new Error(`Not an email address: ${JSON.stringify(m.to)}`);
  if (!m.subject.trim() || m.subject.length > MAX_SUBJECT || /[\r\n]/.test(m.subject)) throw new Error('The subject must be one line of 1 to 200 characters.');
  if (!m.text.trim()) throw new Error('The message has no text.');
}
