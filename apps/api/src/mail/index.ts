import { LogTransport } from './log';
import { SesTransport } from './ses';
import { isEmailAddress, type MailTransport } from './transport';

export * from './transport';
export { LogTransport, type LoggedMail } from './log';
export { SesTransport, type SesSender } from './ses';

/**
 * Mail settings, read from the environment (docs/email.md):
 *   AMS_MAIL_TRANSPORT       'ses' to send through Amazon SES; anything else (or unset) keeps the log transport
 *   AMS_MAIL_FROM            the sender, "digest@studio.example" or "Practice <digest@studio.example>"; required for ses
 *   AMS_MAIL_REGION          optional SES region (else the SDK's AWS_REGION / profile)
 *   AMS_MAIL_CONFIGURATION_SET  optional SES configuration set (bounce and complaint tracking)
 * SES is used only when AMS_MAIL_TRANSPORT=ses AND a valid AMS_MAIL_FROM are both set. Otherwise nothing is sent:
 * messages go to the log transport, and `reason` says why.
 */
export type MailSettings = { transport: 'log' | 'ses'; from: string | null; region: string | null; configurationSet: string | null; reason: string | null };

/** "a@b.c" or "Display Name <a@b.c>" (no newlines, so it cannot smuggle a header). */
export const isSender = (v: string) => {
  if (/[\r\n]/.test(v)) return false;
  const named = /^[^<>"]{1,80} <([^<>]+)>$/.exec(v);
  return isEmailAddress(named ? named[1] : v);
};

export function mailSettings(env: Record<string, string | undefined> = process.env): MailSettings {
  const wanted = (env.AMS_MAIL_TRANSPORT ?? '').trim().toLowerCase();
  const from = (env.AMS_MAIL_FROM ?? '').trim() || null;
  const region = (env.AMS_MAIL_REGION ?? '').trim() || null;
  const configurationSet = (env.AMS_MAIL_CONFIGURATION_SET ?? '').trim() || null;
  const log = (reason: string | null): MailSettings => ({ transport: 'log', from, region, configurationSet, reason });
  if (wanted !== 'ses') return log(wanted && wanted !== 'log' ? `AMS_MAIL_TRANSPORT=${wanted} is not a transport (use ses or log); nothing is sent.` : null);
  if (!from) return log('AMS_MAIL_TRANSPORT=ses needs AMS_MAIL_FROM; nothing is sent.');
  if (!isSender(from)) return log('AMS_MAIL_FROM is not an email address; nothing is sent.');
  return { transport: 'ses', from, region, configurationSet, reason: null };
}

/** The transport the settings choose. `out` receives the log transport's one-line notes. */
export function mailTransport(settings: MailSettings = mailSettings(), out: ((line: string) => void) | null = null): MailTransport {
  if (settings.transport === 'ses' && settings.from) return SesTransport.create({ from: settings.from, region: settings.region, configurationSet: settings.configurationSet });
  return new LogTransport(out);
}
