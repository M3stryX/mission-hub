CREATE TYPE review_attempt_state AS ENUM (
  'CLAIMED',
  'SESSION_RECORDED',
  'PROMPT_SENT',
  'COMPLETED',
  'FAILED',
  'ABANDONED'
);

CREATE TABLE review_attempts (
  id            SERIAL PRIMARY KEY,
  mission_id    INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  run_id        INTEGER REFERENCES execution_runs(id) ON DELETE CASCADE,
  attempt_id    TEXT NOT NULL UNIQUE,
  state         review_attempt_state NOT NULL DEFAULT 'CLAIMED',
  lease_expires_at TIMESTAMPTZ,
  session_id    TEXT,
  reserved_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  spent_usd     NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
