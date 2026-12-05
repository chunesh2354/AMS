import { SendEmailCommand, SESv2Client, type SendEmailCommandInput } from '@aws-sdk/client-sesv2';
import { checkMessage, type MailMessage, type MailTransport, type SentMail } from './transport';

/** The one call the transport makes; SESv2Client satisfies it, and tests pass a fake. */
export type SesSender = { send(command: SendEmailCommand): Promise<{ MessageId?: string }> };

/**
 * Amazon SES (API v2, AWS SDK v3). Credentials and region come from the SDK's default chain (the instance role on
 * the server, or AWS_REGION / AWS_PROFILE locally); nothing here stores a key. Created only by mailTransport() when
 * AMS_MAIL_TRANSPORT=ses and AMS_MAIL_FROM are both set.
 */
export class SesTransport implements MailTransport {
  readonly name = 'ses' as const;
  constructor(
    private readonly from: string,
    private readonly client: SesSender,
    private readonly configurationSet: string | null = null,
  ) {}

  static create(opts: { from: string; region?: string | null; configurationSet?: string | null }) {
    return new SesTransport(opts.from, new SESv2Client(opts.region ? { region: opts.region } : {}), opts.configurationSet ?? null);
  }

  /** The request SES receives for a message (exposed for tests). */
  input(m: MailMessage): SendEmailCommandInput {
    return {
      FromEmailAddress: this.from,
      Destination: { ToAddresses: [m.to] },
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: 'UTF-8' },
          Body: { Text: { Data: m.text, Charset: 'UTF-8' }, ...(m.html ? { Html: { Data: m.html, Charset: 'UTF-8' } } : {}) },
        },
      },
      ...(this.configurationSet ? { ConfigurationSetName: this.configurationSet } : {}),
    };
  }

  async send(message: MailMessage): Promise<SentMail> {
    checkMessage(message);
    const out = await this.client.send(new SendEmailCommand(this.input(message)));
    return { id: out.MessageId ?? '' };
  }
}
