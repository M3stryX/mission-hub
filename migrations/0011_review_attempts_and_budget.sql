CREATE TYPE review_attempt_state AS ENUM (
  'CLAIMED',
  'SESSION_RECORDED',
  'PROMPT_SENT',
  'VERDICT_RECORDED',
  'TECH_ERROR',
  'TIMED_OUT',
  'SUPERSEDED'
);

CREATE TABLE review_attempts (
  id                  SERIAL PRIMARY KEY,
  mission_id          INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  claim_id            INTEGER NOT NULL UNIQUE REFERENCES mission_claims(id) ON DELETE CASCADE,
  run_id              INTEGER NOT NULL UNIQUE REFERENCES execution_runs(id) ON DELETE CASCADE,
  client_id           TEXT    NOT NULL,
  author_run_id       INTEGER NOT NULL REFERENCES execution_runs(id),
  revision_key        TEXT    NOT NULL,
  prompt_key          TEXT    NOT NULL UNIQUE,
  state               review_attempt_state NOT NULL DEFAULT 'CLAIMED',
  opencode_session_id TEXT,
  prompt_sha256       TEXT,
  session_recorded_at TIMESTAMPTZ,
  prompt_sent_at      TIMESTAMPTZ,
  finished_at         TIMESTAMPTZ,
  verdict             TEXT,
  outcome_code        TEXT,
  outcome_detail      TEXT,
  reserved_cost_usd   NUMERIC(12,6) NOT NULL CHECK (reserved_cost_usd > 0),
  budget_day          DATE    NOT NULL,
  input_tokens        INTEGER,
  output_tokens       INTEGER,
  reasoning_tokens    INTEGER,
  cache_read_tokens   INTEGER,
  cache_write_tokens  INTEGER,
  cost_usd            NUMERIC(12,6),
  cost_computed_usd   NUMERIC(12,6),
  cost_source         TEXT,
  pricing_json        JSONB,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT review_attempts_verdict_check CHECK (
    verdict IS NULL OR verdict IN ('APPROVED','CHANGES_REQUIRED','NEEDS_HUMAN')
  ),
  CONSTRAINT review_attempts_verdict_state_check CHECK (
    (state = 'VERDICT_RECORDED') = (verdict IS NOT NULL)
  ),
  CONSTRAINT review_attempts_session_required CHECK (
    state NOT IN ('SESSION_RECORDED','PROMPT_SENT','VERDICT_RECORDED','TIMED_OUT')
    OR opencode_session_id IS NOT NULL
  ),
  CONSTRAINT review_attempts_prompt_required CHECK (
    state NOT IN ('PROMPT_SENT','VERDICT_RECORDED','TIMED_OUT')
    OR prompt_sent_at IS NOT NULL
  ),
  CONSTRAINT review_attempts_terminal_time CHECK (
    (state IN ('VERDICT_RECORDED','TECH_ERROR','TIMED_OUT','SUPERSEDED')) = (finished_at IS NOT NULL)
  ),
  CONSTRAINT review_attempts_cost_source_check CHECK (
    cost_source IS NULL OR cost_source IN ('calculated_from_tokens','reservation_conservative')
  ),
  CONSTRAINT review_attempts_nonneg_check CHECK (
    (input_tokens IS NULL OR input_tokens >= 0)
    AND (output_tokens IS NULL OR output_tokens >= 0)
    AND (reasoning_tokens IS NULL OR reasoning_tokens >= 0)
    AND (cache_read_tokens IS NULL OR cache_read_tokens >= 0)
    AND (cache_write_tokens IS NULL OR cache_write_tokens >= 0)
    AND (cost_usd IS NULL OR cost_usd >= 0)
    AND (cost_computed_usd IS NULL OR cost_computed_usd >= 0)
  )
);

CREATE INDEX review_attempts_mission_revision_idx
  ON review_attempts (mission_id, revision_key, id);

CREATE TABLE review_budget_days (
  day           DATE PRIMARY KEY,
  cap_usd       NUMERIC(12,6) NOT NULL CHECK (cap_usd >= 0),
  reserved_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  spent_usd     NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
