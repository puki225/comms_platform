// Static file server for the phone app + a thin proxy to the n8n webhook.
// The browser only ever talks to /api; the n8n URL stays server-side.
// A few actions that are plain database housekeeping (joining tickets of the same customer) are
// answered here straight from Postgres (env DATABASE_URL), so they never need a change in n8n.
const express = require('express');
const path = require('path');

const PORT = process.env.PORT || 3000;
const N8N_URL = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
// The n8n webhook path doubles as the secret: set it to a long random string in the n8n Webhook node
// and the same value here. The browser never sees it.
const WEBHOOK_PATH = (process.env.N8N_WEBHOOK_PATH || 'comms-api').replace(/^\/+/, '');
const WEBHOOK = `${N8N_URL}/webhook/${WEBHOOK_PATH}`;

// ---- Postgres (the COMMS database only: the one holding comms_conversations) -------------------
let pool = null;
// Either DATABASE_URL (one connection string) or the separate PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE
// variables (safer when the password has special characters like @ # / ?).
const DB_CONFIGURED = () => !!(process.env.DATABASE_URL || process.env.PGHOST);
function getPool() {
  if (pool || !DB_CONFIGURED()) return pool;
  const { Pool } = require('pg');
  const host = process.env.DATABASE_URL || process.env.PGHOST;
  const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(host);
  const opts = { max: 3, ssl: local || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } };
  if (process.env.DATABASE_URL) opts.connectionString = process.env.DATABASE_URL.trim().replace(/^["']|["']$/g, '');
  pool = new Pool(opts);
  pool.on('error', (e) => console.error('pg pool error', e.message));
  return pool;
}
// ---- Finance Postgres (READ ONLY: this code only ever runs SELECTs there) ----------------------------------
// FINANCE_DATABASE_URL, or FINANCE_PGHOST / FINANCE_PGPORT / FINANCE_PGUSER / FINANCE_PGPASSWORD / FINANCE_PGDATABASE.
// Use a read-only database user.
let finPool = null;
const FIN_CONFIGURED = () => !!(process.env.FINANCE_DATABASE_URL || process.env.FINANCE_PGHOST);
function getFinPool() {
  if (finPool || !FIN_CONFIGURED()) return finPool;
  const { Pool } = require('pg');
  const e = process.env;
  const host = e.FINANCE_DATABASE_URL || e.FINANCE_PGHOST;
  const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(host);
  const opts = { max: 2, ssl: local || e.PGSSL === 'off' ? false : { rejectUnauthorized: false }, options: '-c default_transaction_read_only=on', statement_timeout: 8000 };
  if (e.FINANCE_DATABASE_URL) opts.connectionString = e.FINANCE_DATABASE_URL.trim().replace(/^["']|["']$/g, '');
  else Object.assign(opts, { host: e.FINANCE_PGHOST, port: +(e.FINANCE_PGPORT || 5432), user: e.FINANCE_PGUSER, password: e.FINANCE_PGPASSWORD, database: e.FINANCE_PGDATABASE });
  finPool = new Pool(opts);
  finPool.on('error', (er) => console.error('finance pg pool error', er.message));
  return finPool;
}

// Live order details for a ticket: what was bought (title, ASIN, SKU, qty, price), order total and purchase date.
async function orderDetails(db, fin, ticketId) {
  const t = (await db.query('SELECT order_id, order_source FROM comms_conversations WHERE id = $1', [ticketId])).rows[0];
  if (!t || !t.order_id) return { found: false, reason: 'no_order' };
  const id = String(t.order_id).trim();
  const looksAmazon = /^\d{3}-\d{7}-\d{7}$/.test(id);
  if (looksAmazon || t.order_source === 'amazon') {
    const o = (await fin.query(
      `SELECT amazon_order_id, order_date, status, currency, gross_revenue, total_refunded, shipping_country, fulfillment_channel
       FROM amazon_orders WHERE amazon_order_id = $1`, [id])).rows[0];
    if (o) {
      const lines = (await fin.query(
        `SELECT asin, sku, title, quantity, unit_price, unit_price_currency, promotion_discount, quantity_refunded, amount_refunded
         FROM amazon_order_lines WHERE amazon_order_id = $1 ORDER BY id`, [id])).rows;
      return { found: true, source: 'amazon', order_id: id, date: o.order_date, currency: o.currency, total: o.gross_revenue, refunded: o.total_refunded,
        status: o.status, ships_to: o.shipping_country, channel: o.fulfillment_channel,
        items: lines.map((l) => ({ asin: l.asin, sku: l.sku, title: l.title, qty: l.quantity, unit_price: l.unit_price, line_total: l.unit_price == null ? null : (Number(l.unit_price) * (l.quantity || 1)).toFixed(2), discount: l.promotion_discount, refunded: l.amount_refunded })) };
    }
  }
  const num = id.replace(/^#/, '');
  const so = (await fin.query(
    `SELECT shopify_order_id, shopify_order_number, order_date, currency, gross_revenue, total_refunded, financial_status, fulfillment_status, shipping_country
     FROM shopify_orders WHERE shopify_order_number = $1 LIMIT 1`, [num])).rows[0];
  if (so) {
    const lines = (await fin.query(
      `SELECT l.sku, l.product_title, l.variant_title, l.quantity, l.unit_price, l.discount_per_unit, l.line_gross, l.amount_refunded,
              (SELECT p.asin FROM sku_parameters p WHERE p.sku = l.sku AND p.asin IS NOT NULL LIMIT 1) AS asin
       FROM shopify_order_lines l WHERE l.shopify_order_id = $1 ORDER BY l.id`, [so.shopify_order_id])).rows;
    return { found: true, source: 'shopify', order_id: num, date: so.order_date, currency: (so.currency || '').trim(), total: so.gross_revenue, refunded: so.total_refunded,
      status: [so.financial_status, so.fulfillment_status].filter(Boolean).join(' / '), ships_to: so.shipping_country,
      items: lines.map((l) => ({ asin: l.asin, sku: l.sku, title: [l.product_title, l.variant_title].filter(Boolean).join(' · '), qty: l.quantity, unit_price: l.unit_price, line_total: l.line_gross, discount: l.discount_per_unit, refunded: l.amount_refunded })) };
  }
  return { found: false, reason: 'not_in_finance_db' };
}

const SHOPIFY_SENDER = '%@shopify.com';
// Same mailbox even if written differently: case, spaces, <angle brackets>, +tags, and dots/googlemail for Gmail.
const NORM = (col) => `(CASE
  WHEN lower(btrim(${col}, ' <>"')) ~ '@(gmail|googlemail)\\.com$'
    THEN replace(regexp_replace(lower(btrim(${col}, ' <>"')), '(\\+[^@]*)?@.*$', ''), '.', '') || '@gmail.com'
  ELSE regexp_replace(lower(btrim(${col}, ' <>"')), '\\+[^@]*@', '@') END)`;

// Fold the other tickets of the same customer email into `targetId`. History is never touched.
// includeDone=false (automatic mode) only folds open tickets (Inbound / Order ID).
async function mergeInto(db, targetId, includeDone, withIds) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const t = (await c.query(`SELECT id, ${NORM('customer_email')} AS em, status FROM comms_conversations WHERE id = $1 FOR UPDATE`, [targetId])).rows[0];
    if (!t) { await c.query('ROLLBACK'); return { id: targetId, merged: 0, messages: 0 }; }
    // withIds: tickets picked by hand (any email); otherwise every ticket of the same mailbox
    const others = (withIds && withIds.length
      ? await c.query(`SELECT id, status FROM comms_conversations WHERE id = ANY($1::int[]) AND id <> $2 AND status <> 'history' FOR UPDATE`, [withIds, t.id])
      : await c.query(
        `SELECT id, status FROM comms_conversations
         WHERE id <> $1 AND ${NORM('customer_email')} = $2 AND status <> 'history' AND ($3 OR status <> 'done') FOR UPDATE`,
        [t.id, t.em, includeDone])).rows;
    if (!others.length) { await c.query('ROLLBACK'); return { id: t.id, merged: 0, messages: 0 }; }
    const ids = others.map((o) => o.id);
    const moved = await c.query('UPDATE comms_messages SET conversation_id = $1 WHERE conversation_id = ANY($2::int[])', [t.id, ids]);
    // keep the matched order: if the surviving ticket has none, take the most recent one from the folded tickets
    await c.query(
      `UPDATE comms_conversations c SET order_id = o.order_id, order_source = o.order_source, order_json = o.order_json
       FROM (SELECT order_id, order_source, order_json FROM comms_conversations
             WHERE id = ANY($2::int[]) AND order_id IS NOT NULL ORDER BY last_message_at DESC LIMIT 1) o
       WHERE c.id = $1 AND c.order_id IS NULL`, [t.id, ids]);
    const reopen = t.status === 'done' && others.some((o) => o.status !== 'done');
    const reopenTo = others.some((o) => o.status === 'processing') ? 'processing' : others.some((o) => o.status === 'needs_order_id') ? 'needs_order_id' : 'inbound';
    await c.query(
      `UPDATE comms_conversations SET
         last_message_at = GREATEST(last_message_at, COALESCE((SELECT max(sent_at) FROM comms_messages WHERE conversation_id = $1), last_message_at)),
         status = CASE WHEN $2 THEN $3 ELSE status END,
         closed_at = CASE WHEN $2 THEN NULL ELSE closed_at END,
         updated_at = now()
       WHERE id = $1`, [t.id, reopen, reopenTo]);
    await c.query('DELETE FROM comms_conversations WHERE id = ANY($1::int[])', [ids]);
    await c.query('COMMIT');
    return { id: t.id, merged: ids.length, messages: moved.rowCount };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

// Processing -> Done once the refund / replacement / return has actually been carried out.
async function markProcessed(db, id) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL comms.processed = 'on'"); // tells the status trigger this 'done' is intended
    const r = await c.query(
      `UPDATE comms_conversations SET status = 'done', closed_at = now(), updated_at = now(),
         draft_kind = NULL, drafts = NULL, recommended_action = NULL, ai_reasoning = NULL
       WHERE id = $1 AND status <> 'history' RETURNING id, status, final_action`, [id]);
    await c.query('COMMIT');
    return r.rows[0] || { id, status: null };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

// The board, straight from Postgres (same shape the n8n "Load board" node returns).
async function loadBoard(db) {
  const r = await db.query(
    `SELECT COALESCE(jsonb_agg(t ORDER BY t.last_message_at DESC), '[]'::jsonb) AS conversations,
            (SELECT count(*) FROM comms_conversations WHERE status = 'history') AS history_total
     FROM (
       SELECT c.id, c.customer_name, c.customer_email, c.subject, c.status, c.draft_kind, c.order_id, c.order_source,
              c.recommended_action, c.last_message_at, c.closed_at, c.final_action,
              (SELECT left(m.body, 160) FROM comms_messages m WHERE m.conversation_id = c.id AND m.direction = 'in' ORDER BY m.sent_at DESC, m.id DESC LIMIT 1) AS snippet
       FROM comms_conversations c
       WHERE c.status IN ('inbound', 'needs_order_id', 'processing') OR (c.status = 'done' AND c.closed_at > now() - interval '14 days')
       ORDER BY c.last_message_at DESC
       LIMIT 300
     ) t`);
  return r.rows[0];
}

// Number of other (non-history) tickets from the same customer email.
async function relatedCount(db, id) {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM comms_conversations o, comms_conversations c
     WHERE c.id = $1 AND o.id <> c.id AND o.status <> 'history' AND ${NORM('o.customer_email')} = ${NORM('c.customer_email')}`, [id]);
  return r.rows[0].n;
}

// Tickets you could merge into `id`: same mailbox first, then same name, then the most recent.
async function candidates(db, id) {
  const r = await db.query(
    `SELECT o.id, o.customer_name, o.customer_email, o.subject, o.status, o.last_message_at,
            (${NORM('o.customer_email')} = ${NORM('c.customer_email')}) AS same_email,
            (lower(btrim(o.customer_name)) = lower(btrim(c.customer_name))) AS same_name
     FROM comms_conversations o, comms_conversations c
     WHERE c.id = $1 AND o.id <> c.id AND o.status <> 'history'
     ORDER BY same_email DESC, same_name DESC, o.last_message_at DESC LIMIT 25`, [id]);
  return r.rows;
}

// Automatic: one ticket per customer email, Done ones included (the most recently active one survives;
// if any of the folded tickets was still open, the result is open).
async function consolidate(db) {
  const groups = (await db.query(
    `SELECT (array_agg(id ORDER BY last_message_at DESC, id DESC))[1] AS keep
     FROM comms_conversations
     WHERE status <> 'history' AND customer_email NOT ILIKE $1
     GROUP BY ${NORM('customer_email')} HAVING count(*) > 1`, [SHOPIFY_SENDER])).rows;
  let merged = 0;
  for (const g of groups) merged += (await mergeInto(db, g.keep, true)).merged;
  return merged;
}

const app = express();
app.disable('x-powered-by');
app.get('/health', async (_req, res) => {
  const out = { ok: true, db: DB_CONFIGURED(), finance_db: FIN_CONFIGURED() };
  if (FIN_CONFIGURED()) { try { await getFinPool().query('SELECT 1 FROM amazon_orders LIMIT 1'); out.finance_ok = true; } catch (e) { out.finance_ok = false; out.finance_error = String(e.message || e).slice(0, 160); } }
  const db = getPool();
  if (db) {
    try {
      const r = await db.query(`SELECT count(*)::int AS tickets,
        (SELECT count(*)::int FROM (SELECT 1 FROM comms_conversations WHERE status <> 'history' GROUP BY ${NORM('customer_email')} HAVING count(*) > 1) d) AS duplicate_customers
        FROM comms_conversations`);
      Object.assign(out, { comms_tables: true }, r.rows[0]);
    } catch (e) { Object.assign(out, { comms_tables: false, db_error: String(e.message || e) }); }
  }
  res.json(out);
});

async function callN8n(body) {
  const r = await fetch(WEBHOOK, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(100000),
  });
  return { status: r.status, text: await r.text() };
}

app.post('/api', express.json({ limit: '200kb' }), async (req, res) => {
  const body = req.body || {};
  try {
    // ---- answered here (database only) ----
    if (body.action === 'related' || body.action === 'merge' || body.action === 'candidates') {
      const db = getPool();
      if (!db) return res.status(501).json({ error: 'DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD/PGDATABASE) is not set on this service' });
      const id = parseInt(body.id, 10);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'id required' });
      if (body.action === 'related') return res.json({ related: await relatedCount(db, id) });
      if (body.action === 'candidates') return res.json({ tickets: await candidates(db, id) });
      const picked = Array.isArray(body.with) ? body.with.map((x) => parseInt(x, 10)).filter(Number.isInteger) : null;
      return res.json(await mergeInto(db, id, true, picked));
    }
    if (body.action === 'processed') {
      const db = getPool();
      if (!db) return res.status(501).json({ error: 'DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD/PGDATABASE) is not set on this service' });
      const id = parseInt(body.id, 10);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'id required' });
      return res.json(await markProcessed(db, id));
    }
    if (body.action === 'order') {
      const db = getPool(), fin = getFinPool();
      if (!db || !fin) return res.json({ found: false, reason: 'finance_db_not_configured' });
      const id = parseInt(body.id, 10);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'id required' });
      try { return res.json(await orderDetails(db, fin, id)); }
      catch (e) { return res.json({ found: false, reason: 'finance_db_error', detail: String(e.message || e).slice(0, 160) }); }
    }
    // ---- everything else goes to n8n ----
    if (body.action === 'board' && getPool()) {
      try { await consolidate(getPool()); } catch (e) { console.error('consolidate failed', e.message); }
      try { return res.json(await loadBoard(getPool())); } catch (e) { console.error('board query failed, falling back to n8n', e.message); }
    }
    let r;
    try { r = await callN8n(body); }
    catch (e) { return res.status(502).json({ error: 'n8n unreachable', detail: String(e.message || e) }); }
    res.status(r.status).type('application/json').send(r.text);
  } catch (e) {
    res.status(500).json({ error: 'backend error', detail: String(e.message || e) });
  }
});

app.use(express.static(path.join(__dirname, 'public')));
if (require.main === module) app.listen(PORT, '0.0.0.0', () => console.log(`Comms app on :${PORT} -> ${N8N_URL}/webhook/<path> | db ${DB_CONFIGURED() ? 'on' : 'off'}`));
module.exports = { loadBoard, app, mergeInto, relatedCount, consolidate, candidates, orderDetails, markProcessed };
