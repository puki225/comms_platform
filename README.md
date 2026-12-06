# Comms: customer email kanban, AI-drafted replies

Phone-first board for inbound customer emails. Built on **n8n + Postgres (Railway)**.

```
Shopify ──forward──▶ Gmail ──▶ n8n ──▶ Postgres ◀── n8n ◀── this app (iPhone / desktop)
                                │                     │
                                └── Claude drafts ────┘
```

**Columns:** `Inbound` → `Order ID` → `Done`

1. An email arrives. n8n looks for an Amazon order number (`123-1234567-1234567`) or Shopify number (`#1234`).
2. **Order found** → card stays in *Inbound* with 3 drafts: **Replacement / Refund / Return** (AI recommends one, ★). Tap a chip to swap the draft, edit freely, send.
3. **No order found** → AI drafts a polite "what's your order ID?" email. Send it and the card moves to *Order ID*.
4. When the customer replies with the number, the card jumps back to *Inbound* with the full proposal. You can also type the order ID yourself on the card and tap **Match**.
5. Sending a proposal moves the card to *Done*. A customer reply on a Done thread reopens it.

> **Sending an email is the only automated action.** Choosing "Refund" or "Replacement" drafts the right message and records your choice, but you still issue the refund / create the replacement in Amazon or Shopify.

## Files

| Path | What |
|---|---|
| `sql/schema.sql` | 2 tables: `comms_conversations`, `comms_messages` (idempotent) |
| `n8n/comms-platform.workflow.json` | The whole backend: one workflow, 33 nodes |
| `public/` | The phone app (no build step) |
| `server.js` | Serves `public/` and proxies `POST /api` to the n8n webhook |

## Setup

### 1. Database
Run `sql/schema.sql` in the **same Railway Postgres** that has `amazon_orders` / `amazon_order_lines` (Railway → Postgres → Data → Query, or `psql $DATABASE_URL -f sql/schema.sql`). The workflow reads these existing tables: `amazon_orders`, `amazon_order_lines`, `amazon_customer_returns`, `mcf_order_mapping`.

### 2. Shopify → Gmail
Shopify admin → Settings → Notifications → Sender email / customer email forwarding → your Gmail. Contact-form mail comes from Shopify with the customer in *Reply-To*; the workflow handles that.

### 3. n8n
1. Workflows → **Import from File** → `n8n/comms-platform.workflow.json`
2. Create 3 credentials and select them on the nodes that show a warning:
   - **Gmail OAuth2** (nodes: `Gmail inbound`, `Send email`)
   - **Postgres** pointing at the Railway DB (all `Postgres` nodes; name it "Railway Postgres")
   - **Anthropic API** (the two `AI draft` nodes)
3. Open node **Check API key** and replace `CHANGE_ME_API_KEY` with a long random string. This is the key you type into the app.
4. Optional: in the two `Build prompt` nodes edit `BRAND` and `POLICY` (your rules for when to replace / refund / return). Keep both copies in sync.
5. **Activate** the workflow. The production webhook is `https://<your-n8n>/webhook/comms-api`.

### 4. Deploy the app (Railway)
New service from this repo. Variable: `N8N_URL=https://<your-n8n-host>` (no trailing slash, no `/webhook`). Railway runs `node server.js`; health check is `/health`.

### 5. iPhone
Open the Railway URL in **Safari → Share → Add to Home Screen**. First launch asks for the access key (stored on the phone only; ⚙︎ changes it).

## Costs & safety notes
- Proposals use `claude-sonnet-5-5`, clarification emails `claude-haiku-5-5` (set in `Build prompt`). One call per inbound email.
- The access key protects the n8n webhook. Anyone with the app URL still sees the login screen only, never data.
- If the AI call fails, the card still appears with an empty draft and a note; tap **Redraft**.
- Shopify-number matching uses `mcf_order_mapping` (limited detail). Add a Shopify node in the lookup step if you want line items for Shopify-only orders.
