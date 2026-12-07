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
