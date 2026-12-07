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

-- A returning customer: when a NEW ticket is created for an email address that already has a matched order,
-- copy that order onto it, so the AI proposes a reply right away instead of asking for the order ID again.
CREATE OR REPLACE FUNCTION comms_inherit_order() RETURNS trigger AS $$
DECLARE prev RECORD;
BEGIN
  IF NEW.order_id IS NULL AND NEW.status <> 'history' AND NEW.customer_email IS NOT NULL
     AND lower(NEW.customer_email) NOT LIKE '%@shopify.com' THEN
    SELECT order_id, order_source, order_json INTO prev
    FROM comms_conversations
    WHERE order_id IS NOT NULL AND lower(trim(customer_email)) = lower(trim(NEW.customer_email))
    ORDER BY last_message_at DESC LIMIT 1;
    IF FOUND THEN
      NEW.order_id := prev.order_id; NEW.order_source := prev.order_source; NEW.order_json := prev.order_json;
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_comms_inherit_order ON comms_conversations;
CREATE TRIGGER trg_comms_inherit_order BEFORE INSERT ON comms_conversations
  FOR EACH ROW EXECUTE FUNCTION comms_inherit_order();

-- Kanban flow: Inbound -> Order ID -> Processing -> Done.
--  * a ticket whose order is matched (an AI proposal is ready) sits in Processing, not Inbound;
--  * when n8n "closes" it after you send a replacement/refund/return reply, it stays in Processing until you
--    tap "Mark processed" in the app (that goes through the app server, which sets comms.processed = 'on').
CREATE OR REPLACE FUNCTION comms_status_flow() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'inbound' AND NEW.draft_kind = 'proposal' THEN
    NEW.status := 'processing';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'done' AND OLD.status <> 'done'
     AND NEW.final_action IN ('replacement', 'refund', 'return')
     AND COALESCE(current_setting('comms.processed', true), '') <> 'on' THEN
    NEW.status := 'processing';
    NEW.closed_at := NULL;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_comms_status_flow ON comms_conversations;
CREATE TRIGGER trg_comms_status_flow BEFORE INSERT OR UPDATE ON comms_conversations
  FOR EACH ROW EXECUTE FUNCTION comms_status_flow();

-- One-off: tickets already waiting with a matched order move to Processing.
UPDATE comms_conversations SET status = 'processing' WHERE status = 'inbound' AND draft_kind = 'proposal';
