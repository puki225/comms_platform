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
Run `sql/schema.sql` in the Postgres Comm that should hold the board (re-running it upgrades an older install to support History) (Railway → Postgres → Data → Query, or `psql $DATABASE_URL -f sql/schema.sql`). Order details (items sold, order total, purchase date) are read from your **finance database** (the other Postgres service) with a second credential, read-only access is enough: `amazon_orders`, `amazon_order_lines`, `amazon_customer_returns`, `shopify_orders`, `shopify_order_lines`, `mcf_order_mapping`. If both live in the same database, point both credentials at it.

### 1b. Clean out unrelated emails (only if the database already filled up with everything)
Run `sql/cleanup-noise.sql` (step 1 shows counts, step 2 deletes everything that isn't a "New customer message" thread).

### 2. Shopify → Gmail
Shopify admin → Settings → Notifications → Sender email / customer email forwarding → your Gmail. The workflow reads the whole inbox (except Promotions / Social / Updates / Forums) and keeps only: **Shopify contact-form emails** (`mailer@shopify.com`, subject `New customer message on …`), mail in a **thread that already has a ticket**, and mail from **any address that already has a ticket, whatever the subject** (customers often change it, which makes Gmail start a new thread; `googlemail`/`gmail`, dots and `+tags` count as the same mailbox). Everything else is ignored. A reply from an address that never wrote before and is in a new thread is not picked up. The customer's name, email and message are read from the form's `Name:` / `Email:` / `Comment:` / `Body:` fields. If your Shopify notifications use another language, change the phrase in the `Parse email` / history `Config` nodes.

### 3. n8n
1. Workflows → **Import from File** → `n8n/comms-platform.workflow.json`
2. Create these credentials and select them on the nodes that show a warning:
   - **Gmail OAuth2** (nodes: `Gmail inbound`, the history scan, and `Send email`, which replies from the same Gmail in the customer's thread)
   - **Postgres** pointing at the comms DB (every `Postgres` node except the finance ones; name it "Postgres Comm")
   - **Postgres** pointing at the finance DB (`Lookup order`, `Lookup order (redraft)` and `Live order details`; name it "Finance Postgres")
   - **OpenAI API** (the two `OpenAI model` nodes under each `AI draft` agent). Needs an OpenAI API key with billing enabled.
3. The **App API** webhook node already has its secret path preset in the workflow. Set the same value as `N8N_WEBHOOK_PATH` on the Railway app service. Keep the repo private: that path is the only secret. To change it, edit the **Path** in that node and the Railway variable together.
4. Optional: in the two `Build prompt` nodes edit `BRAND` and `POLICY` (your rules for when to replace / refund / return). Keep both copies in sync.
5. **Activate** the workflow. The production webhook is `https://<your-n8n>/webhook/<that path>`.

### 3b. Scan your old emails into History (once)
In the workflow, open the **Config** node (bottom row, "One-off history scan"): set `AFTER` (e.g. `2025/01/01`) and `LIMIT`, then click **Execute workflow** on the *Run history scan* trigger. It reads `in:inbox -from:me` (skipping Promotions/Social/Updates/Forums), saves each thread as `history`, and can be re-run safely (duplicates are ignored). Start with a small `LIMIT` (e.g. 50) to check it works, then raise it. It does not need the workflow to be active.

### 3c. Catch up emails that were skipped
Customer emails that arrived before this workflow could see them (for example a reply with a different subject, sent earlier) never pass through the Gmail trigger. In the workflow's bottom row, open **Catch-up settings** (`DAYS`, `LIMIT`) and click **Execute workflow** on *Run catch-up*. It reads the last `DAYS` days of the inbox and sends them through the normal inbound path (same filter, duplicates ignored, new ones get an AI draft). It can be re-run safely. If an email was already swallowed by a History scan, open that card under History and tap **Bring to Inbound**.

### 4. Deploy the app (Railway)
New service from this repo. Variables: `N8N_URL=https://<your-n8n-host>` (no trailing slash, no `/webhook`) and `N8N_WEBHOOK_PATH=<the random path you set in the n8n App API node>`. Railway runs `node server.js`; health check is `/health`.

### 5. iPhone
Open the Railway URL in **Safari → Share → Add to Home Screen**. There is no login screen and no API key.

## Costs & safety notes
- The AI is an n8n **AI Agent** node with an **OpenAI Chat Model** attached (default `gpt-4o`, JSON output). Change the model by opening the `OpenAI model` node. The system prompt is built in `Build prompt` (brand, policy and wording live there) and passed to the agent. One call per inbound email.
- The app has no login and there is no API key. **Anyone who knows the app URL, or your n8n webhook path, can read your customers' emails and send replies**, so keep both private and make the webhook path long and random.
- If the AI call fails, the card still appears with an empty draft and a note; tap **Redraft**.
- Shopify-number matching uses `mcf_order_mapping` (limited detail). Add a Shopify node in the lookup step if you want line items for Shopify-only orders.

### Sending
Replies are sent by the Gmail node `Send email` from the Gmail account you connect, inside the customer's Gmail thread. A customer's answer to a Shopify contact-form mail may arrive as a new thread; the board attaches it to their open "Order ID" conversation by email address.

### Refund / replacement buttons
In a Processing ticket's panel (action `act`): **Start refund** and **MCF replacement**. Sending an email never starts a refund or replacement any more; only these buttons do, and only from Processing, once per ticket.
- **Start refund:** records that the refund started (Amazon has no API for sellers to issue a refund, so you press refund in Seller Central or Shopify). The ticket then waits for Amazon to show the refund event.
- **MCF replacement:** you type the ship-to address; n8n builds the MCF order from the order's items (SKU + quantity from the finance DB) and POSTs it to your proxy `/mcf/create` (node `Create MCF order (via proxy)`: put your `x-api-key` there). Only if Amazon answers successfully is the ticket marked started (id `Replacement-<order id>`), and the 15-minute check then looks that id up. Edit `mcfId` / `SPEED` in the `Plan action` node. Every item of the order is sent.

### Stage machine and Amazon confirmation
No new credential: the `Ask Amazon (via proxy)` node sends the same `x-api-key` header your other workflows use for the proxy. Replace `PASTE_YOUR_PROXY_API_KEY` in that node (or switch it to whatever auth you already use).
Every stage change goes through one function (the `stage.js` block at the top of `Build prompt`, `Stage check (send)`, `Stage check (close)` and `Judge Amazon response`). Anything not listed there is refused (HTTP 409 and the app shows the reason), and every move is written to `comms_stage_log` and the ticket's `status` column that the board reads.
- **Inbound → Order ID:** only by sending the clarification email.
- **→ Processing:** the AI found the order. Refund / replacement / return emails can only be sent from Processing and keep the ticket there.
- **Red dot:** any new customer message (also on a Done ticket, which stays in Done) puts a red dot on the card and the tab, and a number on the home-screen icon where the phone supports it. Opening the ticket clears it. Tickets with a red dot are sorted to the top of their column.
- **Refund done outside the app:** if you refund in Seller Central without pressing the button, the 15-minute check still asks Amazon about Processing tickets that have an Amazon order and no recorded action. A refund event posted *after* the ticket was created moves it to Done (refund detected, stored in `confirmation` with `detected: true`). Older refunds on the order are ignored. Replacements made outside the app cannot be detected: use the button.
- **→ Done:** either "Close without replying" (refused while a refund / replacement / return is pending), or the `Every 15 minutes` row: it asks Amazon through your proxy and moves the ticket to Done only on a successful JSON answer, storing it in `confirmation`:
  - **Refund** (Amazon orders): `GET /refund-status/<order id>` must return `ok` with a refund event posted after the ticket was created.
  - **Replacement:** `GET /mcf/fulfillment-orders/<id>` must return the fulfillment order with status RECEIVED / PLANNING / PROCESSING / COMPLETE. The id is `ticket.mcf_order_id` if set, else `Replacement-<order id>` (change `replacementId` in `Plan Amazon check` to match how you name replacement MCF orders).
  - Shopify-order refunds and returns cannot be confirmed from Amazon, so they stay in Processing until you decide how to signal them.
- Deploy the updated amazon-spapi-proxy (adds `/refund-status`) and run `sql/schema.sql` again: it adds the new columns and moves any Done ticket without Amazon confirmation back to Processing.

### How it works now (everything is in the n8n workflow)
The app server is only a proxy to n8n; there is no database access in it. All behaviour is in the workflow so you keep control:
- **Columns:** Inbound (no order matched yet) → Order ID (you asked for it, waiting) → **Processing** (order matched; after you send a replacement / refund / return reply it **stays here**) → Done (only by Amazon confirmation, or "Close without replying" when nothing is pending; there is deliberately no manual "mark processed"). The rules live in `stage.js` (see above).
- **One ticket per customer:** the `Merge same-email tickets` node runs on every board load and folds all tickets of the same mailbox (capitals, spaces, `+tags`, Gmail dots ignored; Done ones included; History and `@shopify.com` senders excluded) into the most recent one, keeping the matched order. For different emails use **Merge with another ticket…** in the app (`Merge: pick tickets` / `move messages` / `delete folded`).
- **Returning customers:** `Lookup thread` reuses the order matched on the customer's earlier ticket, so the AI proposes a reply straight away.
- **Order panel:** `Live order details` reads title, ASIN, SKU, quantity, price, total and purchase date live from the finance database (SELECT only). Shopify SKUs map to ASINs via `sku_parameters`.
- **Credentials:** "Postgres Comm" (comms DB) on every Postgres node except `Lookup order`, `Lookup order (redraft)` and `Live order details`, which use "Finance Postgres" (use a read-only database user).
- **Railway app variables:** only `N8N_URL` and `N8N_WEBHOOK_PATH`. Remove `DATABASE_URL` / `PG*` / `FINANCE_*` if you added them.
- Re-running `sql/schema.sql` also removes the database triggers an earlier version installed.

### Preset the Postgres credentials (no clicking each node)
n8n picks a Postgres credential by itself when the JSON has no credential ID, so nodes can end up on the wrong one. Fix: copy each credential's ID from its address in n8n (`…/credentials/<ID>`) and put it in the workflow JSON: every node with `"name": "Postgres Comm"` gets the comms ID, the three with `"name": "Finance Postgres"` (`Lookup order`, `Lookup order (redraft)`, `Live order details`) get the finance ID. The paste page does this for you: enter both IDs at its top and use the workflow's **Copy** button.

## Database access for debugging
Deploy a second copy of your existing `Postgres-Access` repo as another Railway service with `DATABASE_URL` set to this comms database. Same `/tables`, `/schema/:table`, `/query` endpoints.
