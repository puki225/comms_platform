// Static file server for the phone app + a thin proxy to the n8n webhook.
// The browser only ever talks to /api; the n8n URL stays server-side. All logic lives in the n8n workflow.
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const N8N_URL = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
// The n8n webhook path doubles as the secret: set it to a long random string in the n8n Webhook node
// and the same value here. The browser never sees it.
const WEBHOOK_PATH = (process.env.N8N_WEBHOOK_PATH || 'comms-api').replace(/^\/+/, '');
const WEBHOOK = `${N8N_URL}/webhook/${WEBHOOK_PATH}`;

app.disable('x-powered-by');
app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api', express.json({ limit: '200kb' }), async (req, res) => {
  try {
    const r = await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(100000),
    });
    res.status(r.status).type('application/json').send(await r.text());
  } catch (e) {
    res.status(502).json({ error: 'n8n unreachable', detail: String(e.message || e) });
  }
});

app.use(express.static(path.join(__dirname, 'public')));
if (require.main === module) app.listen(PORT, '0.0.0.0', () => console.log(`Comms app on :${PORT} -> ${N8N_URL}/webhook/<path>`));
module.exports = { app };
