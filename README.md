# Comms: customer email kanban, AI-drafted replies

Phone-first board for inbound customer emails. Built on **n8n + Postgres (Railway)**.

```
Shopify ──forward──▶ Gmail ──▶ n8n ──▶ Postgres ◀── n8n ◀── this app (iPhone / desktop)
                                │                     │
                                └── Claude drafts ────┘
```

**Columns:** `Inbound` → `Order ID` → `Done`, plus **`History`** (old emails you scanned in; nothing active until you pick one)

1. An email arrives. n8n looks for an Amazon order number (`123-1234567-1234567`) or Shopify number (`#1234`).
2. **Order found** → card stays in *Inbound* with 3 drafts: **Replacement / Refund / Return** (AI recommends one, ★). Tap a chip to swap the draft, edit freely, send.
3. **No order found** → AI drafts a polite "what's your order ID?" email. Send it and the card moves to *Order ID*.
4. When the customer replies with the number, the card jumps back to *Inbound* with the full proposal. You can also type the order ID yourself on the card and tap **Match**.
5. Sending a proposal moves the card to *Done*. A customer reply on a Done thread reopens it.
6. **History:** a one-off scan reads your old Gmail and stores it, with no AI calls and nothing sent. Search it in the app (name, email, subject, body, order #), open one, tap **Bring to Inbound**: n8n finds the order in the thread (or you type it) and drafts the reply. A new customer email on a history thread also pulls it into Inbound automatically.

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
Run `sql/schema.sql` in the Railway Postgres that should hold the board (re-running it upgrades an older install to support History) (Railway → Postgres → Data → Query, or `psql $DATABASE_URL -f sql/schema.sql`). Order details (items sold, order total, purchase date) are read from your **finance database** (the other Postgres service) with a second credential, read-only access is enough: `amazon_orders`, `amazon_order_lines`, `amazon_customer_returns`, `shopify_orders`, `shopify_order_lines`, `mcf_order_mapping`. If both live in the same database, point both credentials at it.

### 1b. Clean out unrelated emails (only if the database already filled up with everything)
Run `sql/cleanup-noise.sql` (step 1 shows counts, step 2 deletes everything that isn't a "New customer message" thread).

### 2. Shopify → Gmail
Shopify admin → Settings → Notifications → Sender email / customer email forwarding → your Gmail. Only **Shopify contact-form emails** (subject `New customer message on …`, from `mailer@shopify.com`) and **customers' replies** to them (subject `Re: New customer message …`) are picked up; everything else in the inbox is ignored. The customer's name, email and message are read from the form's `Name:` / `Email:` / `Body:` fields. If your Shopify notifications use another language, change the phrase in the `Gmail inbound` filter and in the history `Config` node.

### 3. n8n
1. Workflows → **Import from File** → `n8n/comms-platform.workflow.json`
2. Create 3 credentials and select them on the nodes that show a warning:
   - **Gmail OAuth2** (nodes: `Gmail inbound` and the history scan; it only *reads*)
   - **SMTP** for your official Zoho address, named "Zoho SMTP" (node `Send email`): host `smtp.zoho.com` (`smtp.zoho.eu` / `.in` / `.com.au` depending on your Zoho region), port `465`, SSL on, user = your full Zoho address, password = a Zoho **app-specific password** (Zoho → Security → App passwords)
   - **Postgres** pointing at the comms DB (every `Postgres` node except `Lookup order`; name it "Railway Postgres")
   - **Postgres** pointing at the finance DB (the two `Lookup order` nodes; name it "Finance Postgres")
   - **OpenAI API** (the two `OpenAI model` nodes under each `AI draft` agent). Needs an OpenAI API key with billing enabled.
3. Open the **App API** webhook node and change its **Path** from `comms-api` to a long random string (e.g. `comms-8f3k2p9x7q1m4z6w`). That path is the only secret: keep it private and set the same value as `N8N_WEBHOOK_PATH` on the Railway app service.
4. Optional: in the two `Build prompt` nodes edit `BRAND` and `POLICY` (your rules for when to replace / refund / return). Keep both copies in sync.
5. **Activate** the workflow. The production webhook is `https://<your-n8n>/webhook/comms-api`.

### 3b. Scan your old emails into History (once)
In the workflow, open the **Config** node (bottom row, "One-off history scan"): set `AFTER` (e.g. `2025/01/01`) and `LIMIT`, then click **Execute workflow** on the *Run history scan* trigger. It reads `in:inbox -from:me` (skipping Promotions/Social/Updates/Forums), saves each thread as `history`, and can be re-run safely (duplicates are ignored). Start with a small `LIMIT` (e.g. 50) to check it works, then raise it. It does not need the workflow to be active.

### 4. Deploy the app (Railway)
New service from this repo. Variables: `N8N_URL=https://<your-n8n-host>` (no trailing slash, no `/webhook`) and `N8N_WEBHOOK_PATH=<the random path you set in the n8n App API node>`. Railway runs `node server.js`; health check is `/health`.

### 5. iPhone
Open the Railway URL in **Safari → Share → Add to Home Screen**. There is no login screen and no API key.

## Costs & safety notes
- The AI is an n8n **AI Agent** node with an **OpenAI Chat Model** attached (default `gpt-4o`, JSON output). Change the model by opening the `OpenAI model` node. The system prompt is built in `Build prompt` (brand, policy and wording live there) and passed to the agent. One call per inbound email.
- The app has no login and there is no API key. **Anyone who knows the app URL, or your n8n webhook path, can read your customers' emails and send replies**, so keep both private and make the webhook path long and random.
- If the AI call fails, the card still appears with an empty draft and a note; tap **Redraft**.
- Shopify-number matching uses `mcf_order_mapping` (limited detail). Add a Shopify node in the lookup step if you want line items for Shopify-only orders.

### Sending from Zoho
Replies go out from your official Zoho address, with `Reply-To` set to your Gmail. Edit the two constants in the `Mail settings (EDIT ME)` node: `FROM` (your Zoho address or an alias on that account) and `REPLY_TO` (the Gmail that receives Shopify's forwards). A customer's answer lands in Gmail as a new thread; the board attaches it to their open "Order ID" conversation by email address.

### Returning customers keep their order
Re-run `sql/schema.sql` once: it adds a small Postgres trigger so a new ticket from an email address that already has a matched order starts with that order, and the AI proposes a reply straight away instead of asking for the order ID again. When tickets are merged, the matched order is kept too.

### One ticket per customer (handled by the Railway app + Postgres, not n8n)
The app's server joins tickets itself, straight in the comms database, so changing it never needs a workflow re-import:
- **Automatic:** every time the board loads, all tickets (Inbound, Order ID and Done) from the same email address are folded into the most recently active one; if any of them was still open the merged ticket is open. History and mail from `@shopify.com` are left alone.
- **Different spelling of the same mailbox** (capitals, spaces, `+tags`, dots in Gmail, `googlemail.com`) counts as the same email.
- **Different email, same person:** open a ticket → **Merge with another ticket…**, tick the tickets to fold in (same-email and same-name ones are listed first) → **Merge**.
- **Manual:** open a ticket; if the same email has other tickets a box shows "N other tickets from this email" and **Merge into this ticket** folds them all in (Done ones too). Tap **Match** afterwards to refresh the AI draft.

This needs a Railway variable on the app service: `DATABASE_URL` = the connection string of the **comms** Postgres (the one with `comms_conversations`; on Railway use a reference variable, e.g. `${{Postgres.DATABASE_URL}}`). If the password contains special characters (`@ # / ?`) and `/health` shows a host error such as `ENOTFOUND`, use instead the five variables `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` (reference variables like `${{Postgres.PGHOST}}`). Without any of these everything else still works and the merge box simply does not appear.

### Order details in the app (read-only finance database)
The order panel lists every item of the order: title, ASIN, SKU, quantity, unit price and line total, plus order total, purchase date, status and refunds. Shopify SKUs are mapped to ASINs through `sku_parameters`. The app reads this live from your finance Postgres with **SELECT only** (the connection is opened read-only). Set on the app service in Railway: `FINANCE_DATABASE_URL` (a read-only user's connection string), or the five `FINANCE_PGHOST`, `FINANCE_PGPORT`, `FINANCE_PGUSER`, `FINANCE_PGPASSWORD`, `FINANCE_PGDATABASE`. Without them the panel shows what n8n saved on the ticket (ASIN included for Amazon orders). `/health` reports `finance_ok`.

### Columns: Inbound → Order ID → Processing → Done
- **Inbound:** new emails that don't have a matched order yet (draft asks for the order ID).
- **Order ID:** you've sent the "what's your order ID?" email and are waiting.
- **Processing:** the order is matched. Reply with a replacement / refund / return (the email is sent and the ticket **stays here**) and do the refund or replacement yourself. There is deliberately **no manual "mark processed"**: a ticket only leaves Processing when the Amazon data confirms it (that sync is not built yet), so nothing is marked done by guesswork.
- **Done:** closed without replying (and, once the sync exists, confirmed refunds / replacements).
This flow lives in Postgres (a trigger in `sql/schema.sql`) and the app server (the board), so it needs **no n8n re-import**. Re-run `sql/schema.sql` once: it adds the new status, the trigger, and moves tickets that already have a matched-order draft from Inbound to Processing. A new email on a Done ticket reopens it (to Processing if the order is known).
