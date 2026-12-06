// Static file server for the phone app + a thin proxy to the n8n webhook.
// The browser only ever talks to /api; the n8n URL stays server-side.
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const N8N_URL = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
const WEBHOOK = `${N8N_URL}/webhook/comms-api`;
// Secret shared with the n8n "Check API key" node. Kept on the server so the browser never needs it.
const API_KEY = process.env.API_KEY || '';

app.disable('x-powered-by');
app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api', express.json({ limit: '200kb' }), async (req, res) => {
  try {
    const r = await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(100000),
    });
    res.status(r.status).type('application/json').send(await r.text());
  } catch (e) {
    res.status(502).json({ error: 'n8n unreachable', detail: String(e.message || e) });
  }
});

app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, '0.0.0.0', () => console.log(`Comms app on :${PORT} -> ${WEBHOOK}`));
