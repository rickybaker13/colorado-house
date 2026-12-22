// Stands in for the database, Telegram and Airbnb, so tests never touch a real
// one. It understands only the few Supabase requests these flows make.
type Row = Record<string, unknown>;

export const db: Record<string, Row[]> = {};
export const telegram: string[] = [];
export const failing = { receipts: false, sourceColumn: false };

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.BOOKING_LINK_SECRET = 'test';
process.env.AIRBNB_ICAL_URL = 'https://airbnb.test/feed.ics';
process.env.TELEGRAM_BOT_TOKEN = 'test';
process.env.TELEGRAM_CHAT_ID = '42';
process.env.PAY_VENMO_HANDLE = '@test';

export function reset() {
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(db, {
    bookings: [], receipt_entries: [], blocked_dates: [], agent_requests: [], pricing: [],
    site_config: [{ key: 'default_nightly_rate', value: '600' }, { key: 'cleaning_fee', value: '350' }],
  });
  telegram.length = 0;
  failing.receipts = false;
  failing.sourceColumn = false;
}

const reply = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === 'airbnb.test') return new Response('BEGIN:VCALENDAR\nEND:VCALENDAR');
  if (url.host === 'api.telegram.org') {
    telegram.push(((await req.json()) as { text?: string }).text ?? '');
    return reply({ ok: true });
  }
  if (url.host !== 'db.test') throw new Error(`Unexpected request to ${url.host}`);

  const table = url.pathname.split('/').pop()!;
  if (table === 'receipt_entries' && failing.receipts) return reply({ code: 'PGRST205', message: 'no such table' }, 404);
  const rows = db[table];
  const match = (r: Row) =>
    [...url.searchParams].every(([k, v]) => {
      if (['select', 'order', 'limit', 'columns'].includes(k)) return true;
      const cell = String(r[k] ?? '');
      if (v === 'not.is.null') return r[k] != null;
      if (v.startsWith('eq.')) return cell === v.slice(3);
      if (v.startsWith('neq.')) return cell !== v.slice(4);
      if (v.startsWith('ilike.')) return cell.toLowerCase() === v.slice(6).replace(/\\/g, '').toLowerCase();
      if (v.startsWith('in.(')) return v.slice(4, -1).split(',').includes(cell);
      if (v.startsWith('gte.')) return cell >= v.slice(4);
      if (v.startsWith('gt.')) return cell > v.slice(3);
      if (v.startsWith('lte.')) return cell <= v.slice(4);
      if (v.startsWith('lt.')) return cell < v.slice(3);
      throw new Error(`Filter not supported in tests: ${k}=${v}`);
    });
  const single = req.headers.get('accept')?.includes('vnd.pgrst.object');
  const send = (found: Row[], status = 200) => reply(single ? found[0] ?? { message: 'none' } : found, single && !found.length ? 406 : status);

  if (req.method === 'GET') return send(structuredClone(rows.filter(match)));
  const body = (await req.json()) as Row | Row[];
  if (req.method === 'POST') {
    const added = (Array.isArray(body) ? body : [body]).map((r) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r }) as Row);
    if (table === 'bookings') for (const r of added) Object.assign(r, { balance_status: 'due' });
    if (table === 'receipt_entries' && added.some((a) => rows.some((r) => r.booking_id === a.booking_id && r.seq === a.seq))) {
      return reply({ code: '23505', message: 'duplicate' }, 409);
    }
    rows.push(...added);
    return send(added, 201);
  }
  if (req.method === 'PATCH') {
    if (table === 'bookings' && failing.sourceColumn && 'source' in body) return reply({ code: 'PGRST204', message: 'no such column' }, 400);
    const hit = rows.filter(match);
    hit.forEach((r) => Object.assign(r, body));
    return send(hit);
  }
  throw new Error(`Not supported in tests: ${req.method}`);
};
