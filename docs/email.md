# Email: the weekly "This week" digest

Practice sends one kind of email today: the Monday digest. It carries the same lists as the
"This week" panel at the top of the studio Overview (`GET /api/v1/overview/week`):

- phases past their end date (not Complete or Cancelled, on Active and Draft projects)
- phases ending in the next 7 days
- overdue tasks (not on projects On hold)
- approvals waiting for the reader's own decision
- people whose timesheet for last week is not submitted (people who had working hours that week)
- people booked over capacity this week or next (confirmed hours above available hours, as on the
  workload grid; bookings on Archived projects are left out)
- projects On hold for more than 30 days, with the reason

Each person gets their own scope, exactly as on screen: principals, operations and finance see the whole
studio, a project manager sees the projects they lead and the people on them. Amounts of money are
never included. An empty digest is not sent.

**Who receives it:** active people with an activated login who hold the principal set, or who manage a
project that is not archived. Suspended studios get nothing.

## How it is built

| Piece | Where |
|---|---|
| The lists | `apps/api/src/modules/overview/week.ts` (`weekDigest`, also behind `GET /overview/week`) |
| The email and the sending loop | `apps/api/src/modules/overview/digest.ts` |
| Mail transports | `apps/api/src/mail/` (`log`, `ses`) |
| The command | `apps/api/src/cli/digest-send.ts`, run as `npm run digest:send` |
| Migration | `packages/db/migrations/015_digest.sql`: `digest_firms()` (the only way for the app role to list active studios: id, name, timezone) and `digest_delivery` (one row per digest sent) |

The command runs as the `ams_app` role, so row-level security applies to every query, one studio at a
time. Each recipient is built and sent in their own transaction: one failure stops no one else, and the
command exits with code 1 if any message failed.

`digest_delivery` has one row per person, week and transport. The row is claimed in the recipient's
transaction before the message goes out, so re-running the command in the same week (a retried cron job),
or two runs overlapping (a run by hand while cron is still going), does not mail anyone twice: the second
run waits for the first one's claim and skips that person. A send that fails rolls its claim back, so the
next run tries that person again. One narrow case remains: if SES accepts a message and the database then
fails before the transaction commits (a dropped connection in that instant), the claim is lost and a retry
mails that person a second time. Each send is also written to the audit trail
(`record_type = 'digest_delivery'`, with the provider's message id).

## Running it

```sh
cd apps/api
npm run digest:send                            # every active studio, each studio's own "today"
npm run digest:send -- --dry-run               # build and print every message; send and record nothing
npm run digest:send -- --as-of=2026-11-09      # pretend today is this date (YYYY-MM-DD)
npm run digest:send -- --firm=<firm uuid>      # one studio (repeatable)
npm run digest:send -- --force                 # send again even if this week's digest went out
npm run digest:send -- --print                 # with the log transport, print each message's text
```

In development, start the API (`npm run dev`, which starts the local database) and run the command in a
second terminal. With no mail settings the transport is `log`: one line per message
(`[mail:log] <id> to <address>: <subject>`) and nothing leaves the machine.

## Settings (environment)

| Variable | Meaning |
|---|---|
| `AMS_MAIL_TRANSPORT` | `ses` to send through Amazon SES. Unset, empty or `log`: the log transport. Anything else is reported and treated as `log`. |
| `AMS_MAIL_FROM` | The sender: `digest@studio.example` or `Practice <digest@studio.example>`. Required for `ses`. |
| `AMS_MAIL_REGION` | Optional SES region. Without it the AWS SDK's own settings apply (`AWS_REGION`, the profile, the instance metadata). |
| `AMS_MAIL_CONFIGURATION_SET` | Optional SES configuration set, for bounce and complaint events. |
| `AMS_APP_URL` | The address people open Practice at, e.g. `https://app.example.in`. Links in the email are built from it; without it the email names each item without a link. Must be an absolute http(s) address. |
| `DATABASE_URL` | Optional. Otherwise the command connects as `ams_app` on the host in `AMS_OWNER_URL` with `AMS_APP_PASSWORD` (as the API does in production), and in development to the local database. |

**SES is used only when `AMS_MAIL_TRANSPORT=ses` and a valid `AMS_MAIL_FROM` are both set.** In every
other case nothing is sent, and the command says why on its first line. No AWS keys are read or stored
by Practice: the SDK uses its default credential chain (on the server, the instance role).

## What is left to set up (not done)

Nothing in AWS has been created or changed for email. Before the first real send:

1. **Verify the sending identity in SES**, in the region you will send from: preferably the whole domain
   (Easy DKIM: add the three CNAME records SES gives you to the domain's DNS), or at least the single
   `AMS_MAIL_FROM` address. Add an SPF include for `amazonses.com` and a DMARC record for the domain, and
   consider a custom MAIL FROM subdomain so SPF aligns.
2. **Leave the SES sandbox.** New accounts can only send to verified addresses, 200 a day. Request
   production access from the SES console (Account dashboard, "Request production access"), describing
   the use: a weekly internal summary to a studio's own principals and project managers, a few dozen
   messages a week.
3. **Let the server send.** Add `ses:SendEmail` to the server's IAM role policy (in `infra/aws/provision.sh`,
   scoped to the verified identity's ARN and, if used, the configuration set), then rerun provisioning.
   No access keys are needed on the server.
4. **Optional: bounces and complaints.** Create a configuration set with an SNS event destination (the
   existing alerts topic is fine to start), and put its name in `AMS_MAIL_CONFIGURATION_SET`.
5. **Settings on the server.** In `/etc/ams/env` add `AMS_MAIL_TRANSPORT=ses`, `AMS_MAIL_FROM=...`,
   `AMS_APP_URL=https://<your domain>` and, if the SES region differs from the server's, `AMS_MAIL_REGION`.
6. **Try it once by hand** on the server, as the `ams` user with that environment:
   `cd /opt/ams/app/apps/api && npm run digest:send -- --dry-run`, then without `--dry-run`.
7. **Schedule it.** A cron entry next to the backup one (`/etc/cron.d/ams-digest`, installed by
   `install-server-files.sh` like `ams-backup`), early on Monday in the studios' timezone. Cron runs in
   UTC: 01:30 UTC is 07:00 in India.

   ```cron
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   30 1 * * 1 ams /bin/bash -c 'set -a; . /etc/ams/env; set +a; cd /opt/ams/app/apps/api && npm run digest:send 2>&1 | logger -t ams-digest; [ "${PIPESTATUS[0]}" = 0 ] || ams-alert "Weekly digest failed"'
   ```

   (A suggestion: this file is not in `infra/` yet.) The output goes to the system log under the tag
   `ams-digest`.

   Each studio's "today" is taken in its own timezone, so one run serves every studio. A rerun in the
   same week skips everyone already mailed.
