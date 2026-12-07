require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.API_KEY;
const MAX_ROWS = 500;
const STATEMENT_TIMEOUT_MS = 8000;

// Unlike a general-purpose proxy, this one refuses to run without a key and can only read.
if (!API_KEY) { console.error('API_KEY is required'); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
});

const app = express();
app.use(express.json({ limit: '100kb' }));

app.get('/health', (req, res) => res.json({ ok: true }));

app.use((req, res, next) => {
  if (req.get('x-api-key') !== API_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

// Every statement runs inside BEGIN READ ONLY ... ROLLBACK: Postgres itself rejects INSERT / UPDATE / DELETE / DDL.
async function readOnly(sql, params = []) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    return await client.query({ text: sql, values: params });
  } catch (e) { broken = true; throw e; }
  finally {
    try { await client.query('ROLLBACK'); } catch (e) { broken = true; }
    client.release(broken);
  }
}

// One statement per request (a trailing ";" is fine). This also stops "COMMIT; <write>" tricks.
const isSingleStatement = (sql) => !/;\s*\S/.test(sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--.*$/gm, ''));

app.get('/tables', async (req, res) => {
  try {
    const { rows } = await readOnly(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    res.json({ tables: rows.map((r) => r.table_name) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/schema/:table', async (req, res) => {
  try {
    const { rows } = await readOnly(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [req.params.table]);
    if (!rows.length) return res.status(404).json({ error: 'Table not found' });
    const { rows: indexes } = await readOnly(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1`, [req.params.table]);
    res.json({ columns: rows, indexes });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/query', async (req, res) => {
  const { sql } = req.body || {};
  if (typeof sql !== 'string' || !sql.trim()) return res.status(400).json({ error: 'Missing "sql" string in request body' });
  if (!isSingleStatement(sql)) return res.status(400).json({ error: 'Send one statement per request' });
  try {
    const result = await readOnly(sql);
    const rows = result.rows || [];
    const truncated = rows.length > MAX_ROWS;
    res.json({ rowCount: result.rowCount, truncated, rows: truncated ? rows.slice(0, MAX_ROWS) : rows });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.listen(PORT, () => console.log(`comms-postgres-access (read-only) listening on port ${PORT}`));
