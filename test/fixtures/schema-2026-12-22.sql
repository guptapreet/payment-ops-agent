-- Our own state only. Payments, refunds and disputes live in the gateway, which is the source of truth.
-- Plain Postgres SQL. Money is integer paise.

CREATE TABLE IF NOT EXISTS webhook_events (
  id          text PRIMARY KEY,             -- the gateway's event id: a second delivery hits this key
  type        text NOT NULL,
  customer_id text,
  object_id   text,
  status      text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'done', 'failed')),
  attempts    int  NOT NULL DEFAULT 0,
  received_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id            bigserial PRIMARY KEY,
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
  customer_id text NOT NULL,
  due_at      timestamptz NOT NULL,
  created_at  timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'running', 'done', 'cancelled')),
  PRIMARY KEY (invoice_id, attempt)         -- attempt 2 of an invoice can only ever be scheduled once
);

-- Simulated outbox. Nothing is really emailed.
CREATE TABLE IF NOT EXISTS notifications (
  dedupe_key  text PRIMARY KEY,
  customer_id text NOT NULL,
  template    text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id           bigserial PRIMARY KEY,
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
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
  decided_by   text,
  decided_at   timestamptz,
  result       text,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL
);
-- Only one open request per charge or subscription.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_approval ON approvals (action, target_id) WHERE status IN ('pending', 'approved');

CREATE TABLE IF NOT EXISTS audit_log (
  id      bigserial PRIMARY KEY,
  at      timestamptz NOT NULL,
  actor   text NOT NULL,
  event   text NOT NULL,
  subject text NOT NULL,
  detail  jsonb NOT NULL
);
CREATE OR REPLACE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE OR REPLACE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
CREATE OR REPLACE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_is_append_only();
