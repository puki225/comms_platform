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
    await c.query(
      `UPDATE comms_conversations SET
         last_message_at = GREATEST(last_message_at, COALESCE((SELECT max(sent_at) FROM comms_messages WHERE conversation_id = $1), last_message_at)),
         status = CASE WHEN $2 THEN 'inbound' ELSE status END,
         closed_at = CASE WHEN $2 THEN NULL ELSE closed_at END,
         updated_at = now()
       WHERE id = $1`, [t.id, reopen]);
    await c.query('DELETE FROM comms_conversations WHERE id = ANY($1::int[])', [ids]);
    await c.query('COMMIT');
    return { id: t.id, merged: ids.length, messages: moved.rowCount };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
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
  const out = { ok: true, db: DB_CONFIGURED() };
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
    // ---- everything else goes to n8n ----
    if (body.action === 'board' && getPool()) { try { res.set('x-merged', String(await consolidate(getPool()))); } catch (e) { console.error('consolidate failed', e.message); res.set('x-merge-error', String(e.message).slice(0, 120)); } }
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
module.exports = { app, mergeInto, relatedCount, consolidate, candidates };
