/**
 * A small RFC 4180 CSV reader: comma separated, fields optionally in double quotes, "" inside quotes is one quote,
 * quoted fields may hold commas and line breaks, CRLF or LF line ends, a UTF-8 byte order mark is ignored.
 * Returns the rows as arrays of strings (fields are not trimmed here). Wholly blank lines are dropped, each row keeps
 * its 1-based line number in the file (the header is line 1), so errors can point at the spreadsheet row.
 */
export type CsvRow = { line: number; fields: string[] };

export class CsvError extends Error {
  constructor(message: string, public line: number) { super(message); }
}

export function parseCsv(text: string): CsvRow[] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endField = () => { fields.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (fields.some((f) => f.trim() !== '')) rows.push({ line: rowLine, fields });
    fields = [];
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      if (ch === '\n') line += 1;
      field += ch; i += 1; continue;
    }
    if (ch === '"') {
      if (field.trim() !== '') throw new CsvError(`Line ${line}: a quote can only start a field.`, line);
      field = ''; quoted = true; i += 1; continue;
    }
    if (ch === ',') { endField(); i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      endRow();
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
      line += 1; rowLine = line;
      continue;
    }
    field += ch; i += 1;
  }
  if (quoted) throw new CsvError(`Line ${rowLine}: a quoted field is not closed.`, rowLine);
  if (field !== '' || fields.length) endRow();
  return rows;
}

/** One value written for a CSV file: quoted when it holds a comma, quote or line break. */
export const csvField = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** A header cell as a key: lower case, anything that is not a letter or digit becomes one underscore. "PM email" is pm_email. */
export const headerKey = (h: string) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
