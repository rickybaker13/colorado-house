// Stands in for the database, Telegram and Airbnb, so tests never touch a real
// one. It understands only the few Supabase requests these flows make.
type Row = Record<string, unknown>;

export const db: Record<string, Row[]> = {};
export const telegram: string[] = [];
/** Messages the site rewrote, by message ID. */
export const telegramEdits: { id: number; text: string; buttons: boolean }[] = [];
export const failing = { receipts: false, sourceColumn: false, telegram: false, bookingSaves: 0 };

/** Card payments as Square sees them. `charges` counts money actually taken. */
export const square = {
  payments: {} as Record<string, { id: string; status: string; amount: number; tag?: string }>,
  /** Every request ID used, and the card and payment it was used for. */
  byKey: {} as Record<string, { source: string; payment?: string }>,
  charges: 0,
  /** How many payment searches still work while the mode is 'lost' or 'down'. */
  lookups: 0,
  /** 'lost': does the work, then the reply never arrives. 'down': does nothing. */
  mode: 'ok' as 'ok' | 'lost' | 'down' | 'declined',
  /** The practice run sets this to use Square's real test system instead. */
  sandbox: false,
};
const realFetch = globalThis.fetch;

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.BOOKING_LINK_SECRET = 'test';
process.env.AIRBNB_ICAL_URL = 'https://airbnb.test/feed.ics';
process.env.TELEGRAM_BOT_TOKEN = 'test';
process.env.TELEGRAM_CHAT_ID = '42';
process.env.PAY_VENMO_HANDLE = '@test';
process.env.SQUARE_ACCESS_TOKEN = 'test';
process.env.SQUARE_LOCATION_ID = 'test';

export function reset() {
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(db, {
    bookings: [], receipt_entries: [], traveler_passkeys: [], approval_challenges: [], blocked_dates: [], agent_requests: [], pricing: [],
    site_config: [{ key: 'default_nightly_rate', value: '600' }, { key: 'cleaning_fee', value: '350' }],
  });
  telegram.length = telegramEdits.length = 0;
  failing.receipts = false;
  Object.assign(failing, { sourceColumn: false, telegram: false, bookingSaves: 0 });
  Object.assign(square, { payments: {}, byKey: {}, charges: 0, lookups: 0, mode: 'ok' });
}

const reply = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === 'airbnb.test') return new Response('BEGIN:VCALENDAR\nEND:VCALENDAR');
  if (url.host === 'api.telegram.org') {
    if (failing.telegram) throw new TypeError('fetch failed');
    const m = (await req.json()) as { text?: string; message_id?: number; reply_markup?: unknown };
    if (url.pathname.endsWith('/editMessageText')) telegramEdits.push({ id: m.message_id!, text: m.text ?? '', buttons: Boolean(m.reply_markup) });
    telegram.push(m.text ?? '');
    return reply({ ok: true, result: { message_id: 1000 + telegram.length } });
  }
  if (url.host === 'connect.squareupsandbox.com') {
    if (!square.sandbox) return fakeSquare(req, url);
    const res = await realFetch(req);
    const lost = square.mode === 'lost' && req.method === 'POST' && url.pathname.startsWith('/v2/payments');
    return lost ? reply({ errors: [{ category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR' }] }, 500) : res;
  }
  if (url.host !== 'db.test') throw new Error(`Unexpected request to ${url.host}`);

  const table = url.pathname.split('/').pop()!;
  if (table === 'receipt_entries' && failing.receipts) return reply({ code: 'PGRST205', message: 'no such table' }, 404);
  const rows = db[table];
  const match = (r: Row) =>
    [...url.searchParams].every(([k, v]) => {
      if (['select', 'order', 'limit', 'columns'].includes(k)) return true;
      if (r[k] == null && /^(n?eq|ilike|in|[gl]te?)\./.test(v)) return false; // like SQL, empty never matches
      const cell = String(r[k] ?? '');
      if (v === 'not.is.null') return r[k] != null;
      if (v === 'is.null') return r[k] == null;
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
  // Like a real table: every booking has the column, and a query gets only the columns it asks for.
  const columns = url.searchParams.get('select') ?? '*';
  const view = (r: Row): Row => {
    const full = table === 'bookings' ? { source: null, ...r } : r;
    return columns === '*' ? full : Object.fromEntries(columns.split(',').map((c) => [c, (full as Row)[c]]));
  };
  const single = req.headers.get('accept')?.includes('vnd.pgrst.object');
  const send = (found: Row[], status = 200) => reply(single ? found[0] ?? { message: 'none' } : found, single && !found.length ? 406 : status);

  if (req.method === 'DELETE') {
    db[table] = rows.filter((r) => !match(r));
    return send([]);
  }
  if (req.method === 'GET') return send(structuredClone(rows.filter(match).map(view)));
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
    if (table === 'bookings' && failing.bookingSaves > 0) {
      failing.bookingSaves--;
      return reply({ message: 'database hiccup' }, 400);
    }
    if (table === 'bookings' && failing.sourceColumn && 'source' in body) return reply({ code: 'PGRST204', message: 'no such column' }, 400);
    const hit = rows.filter(match);
    hit.forEach((r) => Object.assign(r, body));
    return send(hit);
  }
  throw new Error(`Not supported in tests: ${req.method}`);
};

async function fakeSquare(req: Request, url: URL): Promise<Response> {
  const [, , kind, id, action] = url.pathname.split('/');
  if (kind === 'customers') return reply({ customer: { id: 'cust' } });
  if (kind === 'cards') return reply({ card: { id: 'card' } });
  if (kind !== 'payments') return reply({ errors: [{ category: 'API_ERROR', code: 'NOT_FOUND' }] }, 404);
  const show = (p: { id: string; status: string }) => reply({ payment: { id: p.id, status: p.status } });
  const refuse = (code: string, status = 400) => reply({ errors: [{ category: 'PAYMENT_METHOD_ERROR', code }] }, status);
  if (req.method === 'GET' && !id) {
    // Square refuses blank settings, and its library sends sort_field blank unless it's set.
    if ([...url.searchParams.values()].includes('')) return refuse('INVALID_ENUM_VALUE');
    if (square.mode !== 'ok' && square.mode !== 'declined' && square.lookups-- <= 0) return refuse('INTERNAL_SERVER_ERROR', 500);
    const total = Number(url.searchParams.get('total'));
    const payments = Object.values(square.payments).filter((p) => p.amount === total);
    return reply({ payments: payments.map((p) => ({ id: p.id, status: p.status, reference_id: p.tag })) });
  }
  if (req.method === 'GET') return square.mode === 'down' ? refuse('INTERNAL_SERVER_ERROR', 500) : show(square.payments[id]);
  if (square.mode === 'down') return refuse('INTERNAL_SERVER_ERROR', 500);
  let p = square.payments[id];
  if (action === 'complete' || action === 'cancel') {
    if (p.status !== 'APPROVED') return refuse('BAD_REQUEST');
    p.status = action === 'complete' ? 'COMPLETED' : 'CANCELED';
    if (action === 'complete') square.charges++;
  } else {
    const b = (await req.json()) as { source_id: string; idempotency_key: string; autocomplete: boolean; reference_id?: string; amount_money: { amount: number } };
    if (b.idempotency_key.length > 45 || (b.reference_id ?? '').length > 40) return refuse('VALUE_TOO_LONG');
    const used = square.byKey[b.idempotency_key];
    if (used && used.source !== b.source_id) return refuse('IDEMPOTENCY_KEY_REUSED');
    if (used?.payment) p = square.payments[used.payment];
    else {
      square.byKey[b.idempotency_key] = { source: b.source_id };
      if (square.mode === 'declined' || b.source_id.includes('declined')) return refuse('CARD_DECLINED', 402);
      p = { id: `sq-${Object.keys(square.payments).length + 1}`, status: b.autocomplete ? 'COMPLETED' : 'APPROVED', amount: b.amount_money.amount, tag: b.reference_id };
      square.payments[p.id] = p;
      square.byKey[b.idempotency_key].payment = p.id;
      if (b.autocomplete) square.charges++;
    }
  }
  return square.mode === 'lost' ? refuse('INTERNAL_SERVER_ERROR', 500) : show(p);
}
