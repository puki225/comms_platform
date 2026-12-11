-- Comms platform schema. Safe to re-run (idempotent).
-- Run it in the Railway Postgres you use for the board (credential "Railway Postgres").
-- Orders are looked up in the finance database via the separate "Finance Postgres" credential.

CREATE TABLE IF NOT EXISTS comms_conversations (
  id                 SERIAL PRIMARY KEY,
  gmail_thread_id    TEXT NOT NULL UNIQUE,
  customer_email     TEXT NOT NULL,
  customer_name      TEXT,
  subject            TEXT,
  -- the kanban columns (inbound, needs_order_id, processing, done) + 'history' (old emails you can bring to 'inbound' later)
  status             TEXT NOT NULL DEFAULT 'inbound'
                     CHECK (status IN ('inbound', 'needs_order_id', 'processing', 'done', 'history')),
  -- what the current AI draft is: a proposal (3 options) or an order-ID clarification
  draft_kind         TEXT CHECK (draft_kind IN ('proposal', 'clarification')),
  order_id           TEXT,
  order_source       TEXT CHECK (order_source IN ('amazon', 'shopify', 'manual')),
  order_json         JSONB,
  recommended_action TEXT,           -- replacement | refund | return | clarification
  ai_reasoning       TEXT,
  drafts             JSONB,          -- {"replacement": "...", "refund": "...", "return": "..."} or {"clarification": "..."}
  final_action       TEXT,
  final_reply        TEXT,
  last_message_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at          TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS comms_messages (
  id               SERIAL PRIMARY KEY,
  conversation_id  INT NOT NULL REFERENCES comms_conversations(id) ON DELETE CASCADE,
  gmail_message_id TEXT UNIQUE,
  direction        TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  body             TEXT,
  sent_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade for databases created before the History feature (no-op on fresh installs)
ALTER TABLE comms_conversations DROP CONSTRAINT IF EXISTS comms_conversations_status_check;
ALTER TABLE comms_conversations ADD CONSTRAINT comms_conversations_status_check
  CHECK (status IN ('inbound', 'needs_order_id', 'processing', 'done', 'history'));

CREATE INDEX IF NOT EXISTS idx_comms_conv_status ON comms_conversations (status, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_comms_msg_conv    ON comms_messages (conversation_id, sent_at);

-- The status flow (Inbound -> Order ID -> Processing -> Done), returning-customer order carry-over and same-email
-- merging are all done by the n8n workflow. Remove the database triggers an earlier version installed (safe to re-run).
DROP TRIGGER IF EXISTS trg_comms_inherit_order ON comms_conversations;
DROP TRIGGER IF EXISTS trg_comms_status_flow ON comms_conversations;
DROP FUNCTION IF EXISTS comms_inherit_order();
DROP FUNCTION IF EXISTS comms_status_flow();

-- One-off: tickets already waiting with a matched order move to Processing.
UPDATE comms_conversations SET status = 'processing' WHERE status = 'inbound' AND draft_kind = 'proposal';

-- ---- Stage machine + Amazon confirmation (all decisions are made in n8n; these columns only record them) ----
ALTER TABLE comms_conversations ADD COLUMN IF NOT EXISTS action_sent_at TIMESTAMPTZ;   -- when the refund / replacement / return email went out
ALTER TABLE comms_conversations ADD COLUMN IF NOT EXISTS confirmation   JSONB;         -- Amazon's proof (set only when Amazon answered successfully)
ALTER TABLE comms_conversations ADD COLUMN IF NOT EXISTS confirmed_at   TIMESTAMPTZ;
ALTER TABLE comms_conversations ADD COLUMN IF NOT EXISTS mcf_order_id   TEXT;          -- optional: MCF seller fulfillment order id of the replacement
ALTER TABLE comms_conversations ADD COLUMN IF NOT EXISTS unread         BOOLEAN NOT NULL DEFAULT false;   -- red dot: a customer message you have not opened yet

CREATE TABLE IF NOT EXISTS comms_stage_log (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES comms_conversations(id) ON DELETE CASCADE,
  from_status     TEXT,
  to_status       TEXT NOT NULL,
  event           TEXT NOT NULL,
  detail          TEXT,
  at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_comms_stage_log_conv ON comms_stage_log (conversation_id, at);

-- One-off clean-up: a ticket in Done with a refund / replacement / return that Amazon never confirmed goes back to Processing.
WITH moved AS (
  UPDATE comms_conversations SET status = 'processing', closed_at = NULL, action_sent_at = COALESCE(action_sent_at, updated_at)
  WHERE status = 'done' AND final_action IN ('replacement', 'refund', 'return') AND confirmation IS NULL
  RETURNING id
)
INSERT INTO comms_stage_log (conversation_id, from_status, to_status, event, detail)
SELECT id, 'done', 'processing', 'migration', 'Done without Amazon confirmation' FROM moved;

-- ---- Merged tickets remember their Gmail threads (fixes empty tickets after a history re-scan) ----
CREATE TABLE IF NOT EXISTS comms_thread_aliases (
  gmail_thread_id TEXT PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES comms_conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_comms_alias_conv ON comms_thread_aliases (conversation_id);

-- Clean-up: a history re-scan after a merge created tickets with no messages. Point their threads at the customer's
-- current ticket (so nothing is recreated), then delete the empty shells. Nothing is lost: the messages live in the merged ticket.
WITH empty AS (
  SELECT c.id, c.gmail_thread_id, lower(btrim(c.customer_email)) AS em FROM comms_conversations c
  WHERE c.status = 'history' AND NOT EXISTS (SELECT 1 FROM comms_messages m WHERE m.conversation_id = c.id)
),
alias AS (
  INSERT INTO comms_thread_aliases (gmail_thread_id, conversation_id)
  SELECT e.gmail_thread_id, k.id FROM empty e
  JOIN LATERAL (SELECT id FROM comms_conversations k WHERE k.status <> 'history' AND lower(btrim(k.customer_email)) = e.em
                ORDER BY k.last_message_at DESC LIMIT 1) k ON true
  WHERE e.gmail_thread_id IS NOT NULL
  ON CONFLICT (gmail_thread_id) DO NOTHING
  RETURNING 1
)
DELETE FROM comms_conversations WHERE id IN (SELECT id FROM empty) AND (SELECT count(*) FROM alias) >= 0;

-- ---- Repair: empty tickets in any stage, and Shopify contact-form messages stored with their boilerplate ----
-- 1) Point the threads of message-less tickets at the same customer's ticket that has messages, then delete the shells.
WITH empty AS (
  SELECT c.id, c.gmail_thread_id, lower(btrim(c.customer_email)) AS em FROM comms_conversations c
  WHERE NOT EXISTS (SELECT 1 FROM comms_messages m WHERE m.conversation_id = c.id)
),
target AS (
  SELECT e.id AS empty_id, e.gmail_thread_id, k.id AS keep_id FROM empty e
  JOIN LATERAL (SELECT k.id FROM comms_conversations k
                WHERE k.id NOT IN (SELECT id FROM empty) AND k.status <> 'history'
                  AND replace(regexp_replace(lower(btrim(k.customer_email)), 'googlemail\.com$', 'gmail.com'), '.', '') = replace(regexp_replace(e.em, 'googlemail\.com$', 'gmail.com'), '.', '')
                ORDER BY k.last_message_at DESC LIMIT 1) k ON true
),
repoint AS (UPDATE comms_thread_aliases a SET conversation_id = t.keep_id FROM target t WHERE a.conversation_id = t.empty_id RETURNING 1),
alias AS (
  INSERT INTO comms_thread_aliases (gmail_thread_id, conversation_id)
  SELECT t.gmail_thread_id, t.keep_id FROM target t WHERE t.gmail_thread_id IS NOT NULL
  ON CONFLICT (gmail_thread_id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id RETURNING 1
)
DELETE FROM comms_conversations WHERE id IN (SELECT id FROM empty) AND (SELECT count(*) FROM repoint) >= 0 AND (SELECT count(*) FROM alias) >= 0;

-- 2) Keep only the customer's own words of stored contact-form messages (the text after "Comment:" / "Body:").
UPDATE comms_messages
SET body = btrim(substring(body from '(?:^|\n)[ \t]*(?:Comment|Comments|Body|Message):[ \t]*\n?([\s\S]*)$'))
WHERE direction = 'in' AND body LIKE 'You received a new message%'
  AND body ~ '\n[ \t]*(Comment|Comments|Body|Message):';

-- ---- Refund / replacement are now started from the panel buttons, not by sending an email ----
-- Tickets that only had an email (no button press logged) are no longer "pending": they return to a plain reply state.
UPDATE comms_conversations c SET final_action = 'reply', action_sent_at = NULL
WHERE c.status = 'processing' AND c.final_action IN ('refund', 'replacement', 'return') AND c.confirmation IS NULL
  AND NOT EXISTS (SELECT 1 FROM comms_stage_log l WHERE l.conversation_id = c.id AND l.event = 'action_started');

-- ---- Repair: replies that landed in History tickets because they arrived in the thread of an email WE sent ----
-- (each email sent from the app starts its own Gmail thread, named after the sent message). Fold them into the ticket we sent from.
INSERT INTO comms_thread_aliases (gmail_thread_id, conversation_id)
SELECT h.gmail_thread_id, m.conversation_id
FROM comms_conversations h JOIN comms_messages m ON m.gmail_message_id = h.gmail_thread_id AND m.direction = 'out'
WHERE h.status = 'history' AND h.id <> m.conversation_id AND h.gmail_thread_id IS NOT NULL
ON CONFLICT (gmail_thread_id) DO NOTHING;

UPDATE comms_messages mm SET conversation_id = m.conversation_id
FROM comms_conversations h JOIN comms_messages m ON m.gmail_message_id = h.gmail_thread_id AND m.direction = 'out'
WHERE mm.conversation_id = h.id AND h.status = 'history' AND h.id <> m.conversation_id;

DELETE FROM comms_conversations h
WHERE h.status = 'history' AND NOT EXISTS (SELECT 1 FROM comms_messages x WHERE x.conversation_id = h.id);
