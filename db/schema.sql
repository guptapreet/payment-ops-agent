-- Our own state only. Payments, refunds and disputes live in the gateway, which is the source of truth.
-- Plain Postgres SQL. Money is integer paise. This file runs at every start, so every statement must be repeatable.
--
-- "sandbox" says whose data a row is. Locally there is one, 'main'. In the public demo every visitor has their own.
-- It has no default on purpose: a query that forgets it fails instead of writing into someone else's data.

CREATE TABLE IF NOT EXISTS webhook_events (
  id          text PRIMARY KEY,             -- the gateway's event id: a second delivery hits this key
  sandbox     text NOT NULL,
  type        text NOT NULL,
  customer_id text,
  object_id   text,
  status      text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'done', 'failed')),
  attempts    int  NOT NULL DEFAULT 0,
  next_try_at timestamptz,                  -- null = now
  received_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id            bigserial PRIMARY KEY,
  sandbox       text NOT NULL,
  trigger       text NOT NULL,              -- event type, or 'retry_worker'
  event_id      text,
  customer_id   text,
  object_id     text,
  status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'error')),
  decided_by    text CHECK (decided_by IN ('policy', 'llm', 'fallback')),
  action        text,
  reason        text,
  urgent        boolean NOT NULL DEFAULT false,
  latency_ms    int,
  model_calls   int NOT NULL DEFAULT 0,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  started_at    timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS run_steps (
  run_id bigint NOT NULL REFERENCES runs(id),
  n      int NOT NULL,
  name   text NOT NULL,
  detail jsonb NOT NULL,
  ms     int NOT NULL,
  tokens int NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, n)
);

CREATE TABLE IF NOT EXISTS scheduled_retries (
  invoice_id  text NOT NULL,
  attempt     int  NOT NULL,
  sandbox     text NOT NULL,
  customer_id text NOT NULL,
  due_at      timestamptz NOT NULL,
  created_at  timestamptz NOT NULL,         -- when we looked at the customer's messages, just before deciding
  status      text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'running', 'done', 'cancelled')),
  tries       int  NOT NULL DEFAULT 0,      -- how often we called the gateway for this one attempt
  next_try_at timestamptz,
  PRIMARY KEY (invoice_id, attempt)         -- attempt 2 of an invoice can only ever be scheduled once
);

-- Simulated outbox. Nothing is really emailed.
CREATE TABLE IF NOT EXISTS notifications (
  dedupe_key  text PRIMARY KEY,
  sandbox     text NOT NULL,
  customer_id text NOT NULL,
  template    text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id           bigserial PRIMARY KEY,
  sandbox      text NOT NULL,
  requested_by text NOT NULL,               -- 'agent' or 'mcp'
  run_id       bigint REFERENCES runs(id),
  action       text NOT NULL CHECK (action IN ('refund', 'cancel')),
  target_id    text NOT NULL,               -- charge id or subscription id
  customer_id  text NOT NULL,
  amount       bigint NOT NULL CHECK (amount >= 0),
  currency     text NOT NULL,
  reason       text NOT NULL,
  facts        jsonb NOT NULL,              -- looked up by code, shown next to the reason
  action_hash  text NOT NULL,
  status       text NOT NULL DEFAULT 'pending',
  tries        int  NOT NULL DEFAULT 0,     -- counted BEFORE each gateway call, so a crash during the call is remembered
  next_try_at  timestamptz,
  decided_by   text,
  decided_at   timestamptz,
  result       text,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id      bigserial PRIMARY KEY,
  sandbox text NOT NULL,
  at      timestamptz NOT NULL,
  actor   text NOT NULL,
  event   text NOT NULL,
  subject text NOT NULL,
  detail  jsonb NOT NULL
);

-- Calls made to the model per UTC day. scope is 'all' (protects the free quota) or one sandbox.
CREATE TABLE IF NOT EXISTS model_usage (
  day   date NOT NULL,
  scope text NOT NULL,
  calls int  NOT NULL,
  PRIMARY KEY (day, scope)
);

-- ---------- upgrade a database made before 2026-12-27 (does nothing on a new one) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['webhook_events', 'runs', 'scheduled_retries', 'notifications', 'approvals', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS sandbox text NOT NULL DEFAULT ''main''', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN sandbox DROP DEFAULT', t);
  END LOOP;
END $$;
ALTER TABLE webhook_events    ADD COLUMN IF NOT EXISTS next_try_at timestamptz;
ALTER TABLE scheduled_retries ADD COLUMN IF NOT EXISTS next_try_at timestamptz;
ALTER TABLE scheduled_retries ADD COLUMN IF NOT EXISTS tries int NOT NULL DEFAULT 0;
ALTER TABLE approvals         ADD COLUMN IF NOT EXISTS next_try_at timestamptz;
ALTER TABLE approvals         ADD COLUMN IF NOT EXISTS tries int NOT NULL DEFAULT 0;

-- 'unknown' = the gateway may or may not have done it. A person has to look there and settle it.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed', 'unknown'));

-- Only one open request per charge or subscription. 'unknown' counts as open: a new request would get a new
-- idempotency key, and could refund the same money a second time.
DROP INDEX IF EXISTS one_open_approval;
CREATE UNIQUE INDEX IF NOT EXISTS one_unsettled_approval ON approvals (sandbox, action, target_id) WHERE status IN ('pending', 'approved', 'unknown');

CREATE INDEX IF NOT EXISTS runs_by_sandbox ON runs (sandbox, id);
CREATE INDEX IF NOT EXISTS audit_by_sandbox ON audit_log (sandbox, id);

CREATE OR REPLACE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE OR REPLACE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
CREATE OR REPLACE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_is_append_only();
