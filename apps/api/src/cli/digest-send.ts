/**
 * npm run digest:send [-- --as-of=YYYY-MM-DD] [--firm=<uuid>] [--dry-run] [--force] [--print]
 *
 * Builds the Monday "This week" digest for every principal and project manager of every active studio and sends it
 * through the mail transport (docs/email.md). In development the transport is 'log': messages are recorded and one
 * line per message is printed; nothing leaves the machine. Runs as the ams_app role, so row-level security applies.
 *
 * Database: DATABASE_URL, else ams_app on AMS_OWNER_URL's host with AMS_APP_PASSWORD (as src/main.ts), else the local
 * development database (npm run dev). Links in the email use AMS_APP_URL when it is set.
 * Exit code 0 when nothing failed, 1 when a message failed, 2 for bad arguments or settings.
 */
import pg from 'pg';
import { isoDate, isUuid } from '../http/validation';
import { mailSettings, mailTransport, type LogTransport } from '../mail';
import { appBase, sendWeeklyDigests } from '../modules/overview/digest';
import { appUrl, DEV_PORT } from '../dev/db';

const fail = (message: string): never => { console.error(message); process.exit(2); };

function args(argv: string[]) {
  const out = { asOf: undefined as string | undefined, firmIds: undefined as string[] | undefined, dryRun: false, force: false, print: false };
  for (const a of argv) {
    const [k, v] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, ''];
    if (k === '--as-of') { try { out.asOf = isoDate(v, 'as-of'); } catch { fail('--as-of must be a date as YYYY-MM-DD.'); } }
    else if (k === '--firm') { if (!isUuid(v)) fail('--firm must be a firm id (uuid).'); out.firmIds = [...(out.firmIds ?? []), v]; }
    else if (k === '--dry-run') out.dryRun = true;
    else if (k === '--force') out.force = true;
    else if (k === '--print') out.print = true;
    else fail(`Unknown option ${k}. Options: --as-of=YYYY-MM-DD --firm=<uuid> --dry-run --force --print`);
  }
  return out;
}

function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (process.env.AMS_OWNER_URL) {
    const password = process.env.AMS_APP_PASSWORD ?? fail('Set AMS_APP_PASSWORD (or DATABASE_URL) to reach the database as ams_app.');
    const u = new URL(process.env.AMS_OWNER_URL);
    u.username = 'ams_app';
    u.password = password;
    return u.toString();
  }
  if (process.env.NODE_ENV === 'production') fail('Set DATABASE_URL, or AMS_OWNER_URL and AMS_APP_PASSWORD.');
  return appUrl(DEV_PORT);
}

async function main() {
  const opts = args(process.argv.slice(2));
  const settings = mailSettings();
  if (settings.reason) console.warn(settings.reason);
  if (process.env.AMS_APP_URL && !appBase(process.env.AMS_APP_URL)) fail('AMS_APP_URL must be an absolute http(s) address.');
  const transport = mailTransport(settings, (line) => console.log(line));
  console.log(`Weekly digest: transport ${transport.name}${opts.dryRun ? ' (dry run: nothing is sent)' : ''}.`);

  const pool = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
  try {
    const run = await sendWeeklyDigests(pool, transport, { ...opts, appUrl: process.env.AMS_APP_URL ?? null });
    for (const p of run.previews) {
      console.log(`\n--- ${p.firm} · to ${p.to}\nSubject: ${p.message.subject}\n\n${p.message.text}`);
    }
    if (opts.print && transport.name === 'log') {
      for (const m of (transport as LogTransport).sent) console.log(`\n--- to ${m.to}\nSubject: ${m.subject}\n\n${m.text}`);
    }
    for (const s of run.skipped) console.log(`skipped ${s.firm} · ${s.name}: ${s.reason}`);
    for (const f of run.failed) console.error(`FAILED ${f.firm} · ${f.name} <${f.to}>: ${f.error}`);
    console.log(`${run.firms} ${run.firms === 1 ? 'studio' : 'studios'}: ${run.sent.length} sent, ${run.previews.length} previewed, ${run.skipped.length} skipped, ${run.failed.length} failed.`);
    process.exitCode = run.failed.length ? 1 : 0;
  } finally {
    await pool.end();
  }
}

await main();
