/**
 * Contrat v3.5 — persistance de la revue indépendante : tentatives, sessions,
 * incidents, budget, rapport `review_report`, projection mission.
 *
 * Toutes les opérations publiques ouvrent leur propre transaction ; les
 * helpers `exported for claimMission/releaseClaim/updateRunStatus/addSummary`
 * prennent un `PoolClient` déjà verrouillé par l'appelant.
 */
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  proofSourceType,
  reviewBackoffSeconds,
  reviewBudgetConfig,
  REVIEW_MAX_INCIDENTS_PER_REVISION,
  REVIEW_MAX_VERDICTS_PER_REVISION,
  REVIEW_REPORT_SCHEMA_VERSION,
  round6,
  validateActualBudget,
  validateReviewScope,
  VERDICT_TO_REVIEW_STATE,
  REVIEW_OUTCOME_TO_STATE,
  REVIEW_REPORT_USE,
  type ReviewActualBudget,
  type ReviewReportBody,
  type ReviewVerdict,
} from '../review.js';

// ---------------------------------------------------------------------------
// Erreur unifiée REST/MCP : `{ error: code, ...payload }` avec statut HTTP.
// ---------------------------------------------------------------------------

export class ReviewError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly payload: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = 'ReviewError';
  }
}

export function reviewErrorBody(error: ReviewError): Record<string, unknown> {
  return { error: error.code, ...error.payload };
}

export function isReviewError(error: unknown): error is ReviewError {
  return error instanceof ReviewError;
}

// ---------------------------------------------------------------------------
// Types de lignes
// ---------------------------------------------------------------------------

export interface ReviewAttemptRow {
  id: number;
  mission_id: number;
  claim_id: number;
  run_id: number;
  client_id: string;
  author_run_id: number;
  revision_key: string;
  prompt_key: string;
  state: string;
  opencode_session_id: string | null;
  prompt_sha256: string | null;
  session_recorded_at: Date | string | null;
  prompt_sent_at: Date | string | null;
  finished_at: Date | string | null;
  verdict: string | null;
  outcome_code: string | null;
  outcome_detail: string | null;
  reserved_cost_usd: string | number;
  budget_day: string | Date;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: string | number | null;
  cost_computed_usd: string | number | null;
  cost_source: string | null;
  pricing_json: Record<string, unknown> | null;
  created_at: Date | string;
}

interface ClaimRecord {
  id: number;
  mission_id: number;
  run_id: number;
  client_id: string;
  expires_at: Date;
  released_at: Date | null;
  release_reason: string | null;
}

interface RunRecord {
  id: number;
  mission_id: number;
  client_id: string;
  purpose: string | null;
  status: string;
  revision?: string | null;
}

interface MissionRecord {
  id: number;
  status: string;
}

interface CurrentAuthorRun {
  author_run_id: number;
  revision_key: string;
  status: string;
  client_id: string;
}

export interface ReviewAttemptCounters {
  total: number;
  verdicts: number;
  technicalFailures: number;
  timeouts: number;
  consecutiveIncidents: number;
  escalated: boolean;
  escalationReason: string | null;
  nextEligibleAt: string | null;
}

export interface ReviewReport {
  reportId: number;
  missionId: number;
  reviewedRunId: number;
  reviewerRunId: number;
  reviewerClientId: string;
  reviewedRunClientId: string | null;
  attemptId: number;
  verdict: string;
  reviewState: string;
  reviewedRevision: string;
  session: string;
  contentSha256: string;
  findings: unknown[];
  proofs: unknown[];
  evidenceIds: number[];
  scope: unknown;
  approvedScope?: unknown;
  budget: Record<string, unknown>;
  budgetEvidenceId: number | null;
  budgetDay: string | null;
  reviewCompletedAt: string;
  isCurrent: boolean;
  currentAuthorRunId: number | null;
  currentRevision: string | null;
  supersededBy: { authorRunId: number | null; revision: string | null } | null;
  content?: string;
}

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function dateOnly(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10);
  // pg DATE arrives as a Date at local midnight; take the local calendar day.
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function num(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

export function buildReviewSession(row: ReviewAttemptRow): Record<string, unknown> {
  return {
    attemptId: row.id,
    missionId: row.mission_id,
    claimId: row.claim_id,
    runId: row.run_id,
    clientId: row.client_id,
    authorRunId: row.author_run_id,
    revisionKey: row.revision_key,
    promptKey: row.prompt_key,
    state: row.state,
    session: row.opencode_session_id,
    promptSha256: row.prompt_sha256,
    sessionRecordedAt: iso(row.session_recorded_at),
    promptSentAt: iso(row.prompt_sent_at),
    finishedAt: iso(row.finished_at),
    verdict: row.verdict,
    outcomeCode: row.outcome_code,
    outcomeDetail: row.outcome_detail,
    budget: {
      day: dateOnly(row.budget_day),
      reservedCostUsd: round6(Number(row.reserved_cost_usd)),
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      costUsd: num(row.cost_usd),
      costComputedUsd: num(row.cost_computed_usd),
      costSource: row.cost_source,
      pricing: row.pricing_json,
    },
    createdAt: iso(row.created_at),
  };
}

function terminalError(attempt: ReviewAttemptRow): ReviewError {
  return new ReviewError(409, 'review_attempt_closed', { state: attempt.state });
}

// ---------------------------------------------------------------------------
// Projection mission (§4.2)
// ---------------------------------------------------------------------------

/** Fragment latéral à insérer après `FROM missions m` (colonnes rr_/ar_/ra_). */
export const MISSION_REVIEW_JOIN_SQL = `
LEFT JOIN LATERAL (
  SELECT s.id AS report_id,
         s.created_at AS review_completed_at,
         (s.metadata_json->>'reviewedRunId')::int AS reviewed_run_id,
         s.metadata_json->>'reviewedRevision' AS reviewed_revision,
         CASE s.metadata_json->>'verdict'
           WHEN 'APPROVED' THEN 'APPROVED'
           WHEN 'CHANGES_REQUIRED' THEN 'REJECTED'
           WHEN 'NEEDS_HUMAN' THEN 'PENDING_APPROVAL'
         END AS verdict_state
  FROM summaries s
  JOIN execution_runs r ON r.id = s.run_id
  WHERE r.mission_id = m.id AND s.type = 'review_report'::summary_type
  ORDER BY s.created_at DESC, s.id DESC
  LIMIT 1
) rr ON true
LEFT JOIN LATERAL (
  SELECT r.id AS author_run_id,
         COALESCE(r.revision, 'run:' || r.id) AS revision_key
  FROM execution_runs r
  WHERE r.mission_id = m.id AND r.purpose IS DISTINCT FROM 'independent_review'
  ORDER BY r.id DESC
  LIMIT 1
) ar ON true
LEFT JOIN LATERAL (
  SELECT max(v.id) AS last_verdict_id
  FROM review_attempts v
  WHERE v.mission_id = m.id AND v.revision_key = ar.revision_key
    AND v.state = 'VERDICT_RECORDED'
) lv ON true
LEFT JOIN LATERAL (
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE a.state = 'VERDICT_RECORDED')::int AS verdicts,
         count(*) FILTER (WHERE a.state = 'TECH_ERROR')::int AS technical_failures,
         count(*) FILTER (WHERE a.state = 'TIMED_OUT')::int AS timeouts,
         count(*) FILTER (WHERE a.state IN ('TECH_ERROR','TIMED_OUT')
                            AND a.id > COALESCE(lv.last_verdict_id, 0))::int AS consecutive_incidents,
         max(a.finished_at) FILTER (WHERE a.state IN ('TECH_ERROR','TIMED_OUT')
                            AND a.id > COALESCE(lv.last_verdict_id, 0)) AS last_incident_at
  FROM review_attempts a
  WHERE a.mission_id = m.id AND ar.revision_key IS NOT NULL
    AND a.revision_key = ar.revision_key
) ra ON true
`;

export const MISSION_REVIEW_COLUMNS_SQL = `
rr.report_id, rr.review_completed_at, rr.reviewed_run_id, rr.reviewed_revision, rr.verdict_state,
ar.author_run_id, ar.revision_key AS ar_revision_key,
ra.total AS ra_total, ra.verdicts AS ra_verdicts,
ra.technical_failures AS ra_technical_failures, ra.timeouts AS ra_timeouts,
ra.consecutive_incidents AS ra_consecutive_incidents, ra.last_incident_at AS ra_last_incident_at
`;

interface ProjectionRow {
  report_id?: number | null;
  review_completed_at?: Date | null;
  reviewed_run_id?: number | null;
  reviewed_revision?: string | null;
  verdict_state?: string | null;
  author_run_id?: number | null;
  ar_revision_key?: string | null;
  ra_total?: number | null;
  ra_verdicts?: number | null;
  ra_technical_failures?: number | null;
  ra_timeouts?: number | null;
  ra_consecutive_incidents?: number | null;
  ra_last_incident_at?: Date | null;
}

export function escalationReasonFor(
  verdicts: number,
  technicalFailures: number,
  timeouts: number,
): string | null {
  if (verdicts >= REVIEW_MAX_VERDICTS_PER_REVISION) return 'verdict_limit_reached';
  if (technicalFailures >= REVIEW_MAX_INCIDENTS_PER_REVISION) return 'technical_error_limit_reached';
  if (timeouts >= REVIEW_MAX_INCIDENTS_PER_REVISION) return 'timeout_limit_reached';
  if (technicalFailures + timeouts >= REVIEW_MAX_INCIDENTS_PER_REVISION) return 'incident_limit_reached';
  return null;
}

export function countersFrom(
  verdicts: number,
  technicalFailures: number,
  timeouts: number,
  consecutiveIncidents: number,
  lastIncidentAt: Date | string | null,
): ReviewAttemptCounters {
  const reason = escalationReasonFor(verdicts, technicalFailures, timeouts);
  const escalated = reason !== null;
  let nextEligibleAt: string | null = null;
  if (!escalated && consecutiveIncidents > 0 && lastIncidentAt) {
    const base = lastIncidentAt instanceof Date ? lastIncidentAt : new Date(lastIncidentAt);
    nextEligibleAt = new Date(base.getTime() + reviewBackoffSeconds(consecutiveIncidents) * 1000).toISOString();
  }
  return {
    total: verdicts, // overwritten by caller for total; kept explicit there
    verdicts,
    technicalFailures,
    timeouts,
    consecutiveIncidents,
    escalated,
    escalationReason: reason,
    nextEligibleAt,
  };
}

/** Ajoute les champs de projection revue à une ligne mission. */
export function decorateMissionReview<T extends Record<string, unknown>>(row: T): T {
  const r = row as unknown as ProjectionRow & Record<string, unknown>;
  const reportId = r.report_id ?? null;
  const authorRunId = r.author_run_id ?? null;
  const revisionKey = r.ar_revision_key ?? null;
  const reviewedRunId = r.reviewed_run_id ?? null;
  const reviewedRevision = r.reviewed_revision ?? null;

  const isCurrent =
    reportId !== null &&
    authorRunId !== null &&
    reviewedRunId === authorRunId &&
    reviewedRevision === revisionKey;
  const reviewState = reportId === null ? 'NONE' : isCurrent ? (r.verdict_state ?? 'NONE') : 'STALE';

  let reviewAttempts: ReviewAttemptCounters | null = null;
  if (authorRunId !== null) {
    const counters = countersFrom(
      Number(r.ra_verdicts ?? 0),
      Number(r.ra_technical_failures ?? 0),
      Number(r.ra_timeouts ?? 0),
      Number(r.ra_consecutive_incidents ?? 0),
      r.ra_last_incident_at ?? null,
    );
    counters.total = Number(r.ra_total ?? 0);
    reviewAttempts = counters;
  }

  const out: Record<string, unknown> = { ...row };
  delete out.report_id;
  delete out.review_completed_at;
  delete out.reviewed_run_id;
  delete out.reviewed_revision;
  delete out.verdict_state;
  delete out.author_run_id;
  delete out.ar_revision_key;
  delete out.ra_total;
  delete out.ra_verdicts;
  delete out.ra_technical_failures;
  delete out.ra_timeouts;
  delete out.ra_consecutive_incidents;
  delete out.ra_last_incident_at;

  out.review_state = reviewState;
  out.review_is_current = isCurrent;
  out.review_report_id = reportId;
  out.review_completed_at = r.review_completed_at ? iso(r.review_completed_at as Date) : null;
  out.reviewed_run_id = reviewedRunId;
  out.reviewed_revision = reviewedRevision;
  out.current_author_run_id = authorRunId;
  out.current_revision = revisionKey;
  out.review_attempts = reviewAttempts;
  return out as T;
}

// ---------------------------------------------------------------------------
// Lectures internes
// ---------------------------------------------------------------------------

async function getCurrentAuthorRun(
  client: PoolClient,
  missionId: number,
): Promise<CurrentAuthorRun | null> {
  const res = await client.query<CurrentAuthorRun>(
    `SELECT r.id AS author_run_id,
            COALESCE(r.revision, 'run:' || r.id) AS revision_key,
            r.status, r.client_id
     FROM execution_runs r
     WHERE r.mission_id = $1 AND r.purpose IS DISTINCT FROM 'independent_review'
     ORDER BY r.id DESC
     LIMIT 1`,
    [missionId],
  );
  return res.rows[0] ?? null;
}

async function getAttemptCounters(
  client: PoolClient,
  missionId: number,
  revisionKey: string,
): Promise<ReviewAttemptCounters> {
  const res = await client.query<{
    total: number;
    verdicts: number;
    technical_failures: number;
    timeouts: number;
    consecutive_incidents: number;
    last_incident_at: Date | null;
  }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE a.state = 'VERDICT_RECORDED')::int AS verdicts,
            count(*) FILTER (WHERE a.state = 'TECH_ERROR')::int AS technical_failures,
            count(*) FILTER (WHERE a.state = 'TIMED_OUT')::int AS timeouts,
            count(*) FILTER (WHERE a.state IN ('TECH_ERROR','TIMED_OUT')
                               AND a.id > COALESCE((
                                 SELECT max(v.id) FROM review_attempts v
                                 WHERE v.mission_id = $1 AND v.revision_key = $2
                                   AND v.state = 'VERDICT_RECORDED'
                               ), 0))::int AS consecutive_incidents,
            max(a.finished_at) FILTER (WHERE a.state IN ('TECH_ERROR','TIMED_OUT')
                               AND a.id > COALESCE((
                                 SELECT max(v.id) FROM review_attempts v
                                 WHERE v.mission_id = $1 AND v.revision_key = $2
                                   AND v.state = 'VERDICT_RECORDED'
                               ), 0)) AS last_incident_at
     FROM review_attempts a
     WHERE a.mission_id = $1 AND a.revision_key = $2`,
    [missionId, revisionKey],
  );
  const row = res.rows[0];
  const counters = countersFrom(
    Number(row?.verdicts ?? 0),
    Number(row?.technical_failures ?? 0),
    Number(row?.timeouts ?? 0),
    Number(row?.consecutive_incidents ?? 0),
    row?.last_incident_at ?? null,
  );
  counters.total = Number(row?.total ?? 0);
  return counters;
}

async function findReviewReportForRun(
  client: PoolClient,
  missionId: number,
  authorRunId: number,
): Promise<{ id: number } | null> {
  const res = await client.query<{ id: number }>(
    `SELECT s.id
     FROM summaries s
     JOIN execution_runs r ON r.id = s.run_id
     WHERE r.mission_id = $1
       AND s.type = 'review_report'::summary_type
       AND s.metadata_json->>'reviewedRunId' = $2
     ORDER BY s.id DESC
     LIMIT 1`,
    [missionId, String(authorRunId)],
  );
  return res.rows[0] ?? null;
}

async function lockAttemptByClaim(
  client: PoolClient,
  claimId: number,
): Promise<ReviewAttemptRow | null> {
  const res = await client.query<ReviewAttemptRow>(
    'SELECT * FROM review_attempts WHERE claim_id = $1 FOR UPDATE',
    [claimId],
  );
  return res.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Claim : gardes de revue, fermeture d'expiration, ouverture d'une tentative
// ---------------------------------------------------------------------------

export interface ReviewClaimGuardResult {
  authorRunId: number;
  revisionKey: string;
}

/**
 * Gardes §4.3 et §6.3, évaluées avant toute écriture et avant la fermeture
 * d'un éventuel claim expiré. Lève `ReviewError`.
 */
export async function assertReviewClaimAllowed(
  client: PoolClient,
  mission: MissionRecord,
  requested: { reservedCostUsd: number },
): Promise<ReviewClaimGuardResult> {
  const missionId = mission.id;
  if (mission.status !== 'review') {
    throw new ReviewError(409, 'mission_not_in_review', { missionId, status: mission.status });
  }
  const author = await getCurrentAuthorRun(client, missionId);
  if (!author) {
    throw new ReviewError(409, 'no_author_run', { missionId });
  }
  if (author.status !== 'COMPLETED') {
    throw new ReviewError(409, 'reviewed_run_not_completed', {
      reviewedRunId: author.author_run_id,
      status: author.status,
    });
  }
  const existingReport = await findReviewReportForRun(client, missionId, author.author_run_id);
  if (existingReport) {
    throw new ReviewError(409, 'review_already_recorded', {
      reviewedRunId: author.author_run_id,
      reviewReportId: existingReport.id,
    });
  }
  const counters = await getAttemptCounters(client, missionId, author.revision_key);
  if (counters.escalated) {
    throw new ReviewError(409, 'review_attempts_exhausted', {
      reason: counters.escalationReason,
      verdicts: counters.verdicts,
      technicalFailures: counters.technicalFailures,
      timeouts: counters.timeouts,
    });
  }
  if (counters.nextEligibleAt && Date.now() < new Date(counters.nextEligibleAt).getTime()) {
    throw new ReviewError(409, 'review_backoff_active', {
      nextEligibleAt: counters.nextEligibleAt,
      consecutiveIncidents: counters.consecutiveIncidents,
    });
  }
  const config = reviewBudgetConfig();
  if (
    !Number.isFinite(requested.reservedCostUsd) ||
    requested.reservedCostUsd <= 0 ||
    requested.reservedCostUsd > config.maxReservationUsd
  ) {
    throw new ReviewError(400, 'invalid_request');
  }
  return { authorRunId: author.author_run_id, revisionKey: author.revision_key };
}

/**
 * Ferme une tentative ouverte en TECH_ERROR (règlement conservateur).
 * Utilisé par l'expiration d'un claim, le reclaim et releaseClaim.
 */
export async function closeOpenAttempt(
  client: PoolClient,
  attempt: ReviewAttemptRow,
  actor: string,
  code: string,
): Promise<void> {
  const reserved = round6(Number(attempt.reserved_cost_usd));
  const updated = await client.query<ReviewAttemptRow>(
    `UPDATE review_attempts
     SET state = 'TECH_ERROR', outcome_code = $2, finished_at = now(),
         cost_usd = reserved_cost_usd, cost_computed_usd = NULL,
         cost_source = 'reservation_conservative', pricing_json = NULL
     WHERE id = $1
     RETURNING *`,
    [attempt.id, code],
  );
  const next = updated.rows[0];
  await client.query(
    `UPDATE review_budget_days
     SET reserved_usd = reserved_usd - $2,
         spent_usd = spent_usd + $2,
         updated_at = now()
     WHERE day = $1`,
    [dateOnly(attempt.budget_day), reserved],
  );
  await client.query(
    `INSERT INTO mission_events(mission_id, actor, kind, payload)
     VALUES ($1, $2, 'review.attempt_closed', $3::jsonb)`,
    [
      attempt.mission_id,
      actor,
      JSON.stringify({
        attemptId: attempt.id,
        claimId: attempt.claim_id,
        outcome: 'tech_error',
        code: next.outcome_code,
        state: next.state,
        costUsd: reserved,
        costSource: 'reservation_conservative',
      }),
    ],
  );
  await client.query(
    `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
     VALUES ($1, $2, $2, 'review.attempt_closed', $3::jsonb)`,
    [
      attempt.run_id,
      actor,
      JSON.stringify({ attemptId: attempt.id, outcome: 'tech_error', code: next.outcome_code }),
    ],
  );
}

/** À appeler quand un claim expiré est fermé par reclaim : tente la fermeture de sa tentative. */
export async function closeAttemptForExpiredClaim(
  client: PoolClient,
  claimId: number,
  actor: string,
): Promise<void> {
  const attempt = await lockAttemptByClaim(client, claimId);
  if (attempt && attempt.finished_at === null) {
    await closeOpenAttempt(client, attempt, actor, 'lease_expired');
  }
}

/**
 * Réserve le budget et crée la tentative d'un claim `independent_review`, puis
 * émet `review.attempt_opened` (mission + run). Retourne la tentative créée.
 */
export async function openReviewAttempt(
  client: PoolClient,
  params: {
    missionId: number;
    claimId: number;
    runId: number;
    clientId: string;
    authorRunId: number;
    revisionKey: string;
    reservedCostUsd: number;
  },
): Promise<ReviewAttemptRow> {
  const config = reviewBudgetConfig();
  const requested = round6(params.reservedCostUsd);
  const dayRes = await client.query<{ day: string }>(
    `SELECT to_char(now() AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS day`,
  );
  const day = dayRes.rows[0].day;
  await client.query(
    `INSERT INTO review_budget_days(day, cap_usd) VALUES ($1::date, $2)
     ON CONFLICT (day) DO NOTHING`,
    [day, config.dailyBudgetUsd],
  );
  const budgetRes = await client.query<{
    cap_usd: string | number;
    reserved_usd: string | number;
    spent_usd: string | number;
  }>('SELECT cap_usd, reserved_usd, spent_usd FROM review_budget_days WHERE day = $1::date FOR UPDATE', [day]);
  const budgetRow = budgetRes.rows[0];
  const cap = round6(Number(budgetRow.cap_usd));
  const reserved = round6(Number(budgetRow.reserved_usd));
  const spent = round6(Number(budgetRow.spent_usd));
  const remaining = round6(cap - reserved - spent);
  // Compare in micro-dollars to avoid binary floating point drift.
  if (Math.round((spent + reserved + requested) * 1e6) > Math.round(cap * 1e6)) {
    throw new ReviewError(409, 'review_budget_exceeded', {
      day,
      capUsd: cap,
      reservedUsd: reserved,
      spentUsd: spent,
      requestedUsd: requested,
      remainingUsd: remaining,
    });
  }
  await client.query(
    `UPDATE review_budget_days
     SET reserved_usd = reserved_usd + $2, updated_at = now()
     WHERE day = $1::date`,
    [day, requested],
  );

  const promptKey = `mhrv-m${params.missionId}-c${params.claimId}`;
  const inserted = await client.query<ReviewAttemptRow>(
    `INSERT INTO review_attempts(
       mission_id, claim_id, run_id, client_id, author_run_id, revision_key,
       prompt_key, state, reserved_cost_usd, budget_day
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'CLAIMED',$8,$9::date)
     RETURNING *`,
    [
      params.missionId,
      params.claimId,
      params.runId,
      params.clientId,
      params.authorRunId,
      params.revisionKey,
      promptKey,
      requested,
      day,
    ],
  );
  const attempt = inserted.rows[0];
  const payload = {
    attemptId: attempt.id,
    claimId: params.claimId,
    authorRunId: params.authorRunId,
    revisionKey: params.revisionKey,
    promptKey,
    reservedCostUsd: requested,
    budgetDay: day,
  };
  await client.query(
    `INSERT INTO mission_events(mission_id, actor, kind, payload)
     VALUES ($1, $2, 'review.attempt_opened', $3::jsonb)`,
    [params.missionId, params.clientId, JSON.stringify(payload)],
  );
  await client.query(
    `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
     VALUES ($1, $2, $2, 'review.attempt_opened', $3::jsonb)`,
    [params.runId, params.clientId, JSON.stringify(payload)],
  );
  return attempt;
}

/** Payload additionnel de `claim.acquired` pour un claim de revue. */
export function reviewClaimEventExtra(attempt: ReviewAttemptRow): Record<string, unknown> {
  return {
    reviewAttemptId: attempt.id,
    reservedCostUsd: round6(Number(attempt.reserved_cost_usd)),
    budgetDay: dateOnly(attempt.budget_day),
    promptKey: attempt.prompt_key,
  };
}

// ---------------------------------------------------------------------------
// Session de revue persistée (§5)
// ---------------------------------------------------------------------------

export async function getReviewSessionByClaim(
  pool: Pool,
  claimId: number,
): Promise<Record<string, unknown> | null> {
  const res = await pool.query<ReviewAttemptRow>('SELECT * FROM review_attempts WHERE claim_id = $1', [
    claimId,
  ]);
  return res.rows[0] ? buildReviewSession(res.rows[0]) : null;
}

export async function getReviewSessionsByRunIds(
  pool: Pool,
  runIds: number[],
): Promise<Map<number, Record<string, unknown>>> {
  const map = new Map<number, Record<string, unknown>>();
  if (runIds.length === 0) return map;
  const res = await pool.query<ReviewAttemptRow>(
    'SELECT * FROM review_attempts WHERE run_id = ANY($1::int[])',
    [runIds],
  );
  for (const row of res.rows) map.set(row.run_id, buildReviewSession(row));
  return map;
}

export async function recordReviewSession(
  pool: Pool,
  missionId: number,
  body: { session: string; state: 'SESSION_RECORDED' | 'PROMPT_SENT'; promptSha256: string },
  clientId: string,
): Promise<Record<string, unknown>> {
  return inTransaction(pool, async (client) => {
    const mission = await client.query<MissionRecord>('SELECT id, status FROM missions WHERE id = $1', [
      missionId,
    ]);
    if (!mission.rows[0]) throw new ReviewError(404, 'not_found', { missionId });

    const claimRes = await client.query<ClaimRecord>(
      `SELECT * FROM mission_claims
       WHERE mission_id = $1 AND released_at IS NULL
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [missionId],
    );
    const claim = claimRes.rows[0];
    if (!claim) throw new ReviewError(409, 'claim_required', { missionId });
    if (claim.client_id !== clientId) throw new ReviewError(403, 'claim_not_owned', { claimId: claim.id });
    if (new Date(claim.expires_at).getTime() <= Date.now()) {
      throw new ReviewError(409, 'claim_expired', { claimId: claim.id });
    }

    const runRes = await client.query<RunRecord>(
      'SELECT id, mission_id, client_id, purpose, status FROM execution_runs WHERE id = $1',
      [claim.run_id],
    );
    const run = runRes.rows[0];
    if (!run || run.purpose !== 'independent_review') {
      throw new ReviewError(409, 'review_run_required', { missionId, runId: claim.run_id });
    }

    const attempt = await lockAttemptByClaim(client, claim.id);
    if (!attempt) throw new ReviewError(409, 'review_attempt_missing', { claimId: claim.id });
    if (attempt.finished_at !== null || attempt.state === 'VERDICT_RECORDED') {
      throw terminalError(attempt);
    }

    const same =
      attempt.opencode_session_id === body.session && attempt.prompt_sha256 === body.promptSha256;

    if (attempt.state === 'CLAIMED') {
      if (body.state === 'PROMPT_SENT') {
        throw new ReviewError(409, 'review_attempt_state', {
          state: 'CLAIMED',
          requested: 'PROMPT_SENT',
          missing: ['session'],
        });
      }
      const updated = await client.query<ReviewAttemptRow>(
        `UPDATE review_attempts
         SET opencode_session_id = $2, prompt_sha256 = $3,
             session_recorded_at = now(), state = 'SESSION_RECORDED'
         WHERE id = $1 RETURNING *`,
        [attempt.id, body.session, body.promptSha256],
      );
      const next = updated.rows[0];
      const payload = {
        attemptId: next.id,
        claimId: next.claim_id,
        session: next.opencode_session_id,
        promptSha256: next.prompt_sha256,
      };
      await client.query(
        `INSERT INTO mission_events(mission_id, actor, kind, payload)
         VALUES ($1, $2, 'review.session_recorded', $3::jsonb)`,
        [missionId, clientId, JSON.stringify(payload)],
      );
      await client.query(
        `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
         VALUES ($1, $2, $2, 'review.session_recorded', $3::jsonb)`,
        [next.run_id, clientId, JSON.stringify(payload)],
      );
      return buildReviewSession(next);
    }

    if (attempt.state === 'SESSION_RECORDED') {
      if (body.state === 'SESSION_RECORDED') {
        if (same) return buildReviewSession(attempt);
        throw new ReviewError(409, 'review_session_conflict', {
          recordedSession: attempt.opencode_session_id,
        });
      }
      if (!same) {
        throw new ReviewError(409, 'review_session_conflict', {
          recordedSession: attempt.opencode_session_id,
        });
      }
      const updated = await client.query<ReviewAttemptRow>(
        `UPDATE review_attempts
         SET prompt_sent_at = now(), state = 'PROMPT_SENT'
         WHERE id = $1 RETURNING *`,
        [attempt.id],
      );
      const next = updated.rows[0];
      const payload = { attemptId: next.id, claimId: next.claim_id, session: next.opencode_session_id };
      await client.query(
        `INSERT INTO mission_events(mission_id, actor, kind, payload)
         VALUES ($1, $2, 'review.prompt_sent', $3::jsonb)`,
        [missionId, clientId, JSON.stringify(payload)],
      );
      await client.query(
        `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
         VALUES ($1, $2, $2, 'review.prompt_sent', $3::jsonb)`,
        [next.run_id, clientId, JSON.stringify(payload)],
      );
      return buildReviewSession(next);
    }

    // PROMPT_SENT
    if (body.state === 'SESSION_RECORDED') {
      throw new ReviewError(409, 'review_attempt_state', {
        state: 'PROMPT_SENT',
        requested: 'SESSION_RECORDED',
      });
    }
    if (same) return buildReviewSession(attempt);
    throw new ReviewError(409, 'review_session_conflict', {
      recordedSession: attempt.opencode_session_id,
    });
  });
}

export interface ListReviewSessionsOptions {
  active?: boolean;
  pendingRelease?: boolean;
  missionId?: number;
  state?: string;
  limit?: number;
  offset?: number;
}

export async function listReviewSessions(
  pool: Pool,
  options: ListReviewSessionsOptions,
): Promise<{ reviewSessions: Record<string, unknown>[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const conditions: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (options.pendingRelease) {
    conditions.push('a.finished_at IS NOT NULL AND c.released_at IS NULL');
  } else if (options.active !== false) {
    conditions.push('a.finished_at IS NULL');
  }
  if (options.missionId !== undefined) conditions.push(`a.mission_id = ${push(options.missionId)}`);
  if (options.state) conditions.push(`a.state = ${push(options.state)}::review_attempt_state`);

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const order = options.pendingRelease
    ? 'ORDER BY a.finished_at ASC, a.id ASC'
    : 'ORDER BY a.created_at DESC, a.id DESC';

  const res = await pool.query<
    ReviewAttemptRow & {
      claim_expires_at: Date;
      claim_released_at: Date | null;
      lease_expired: boolean;
    }
  >(
    `SELECT a.*, c.expires_at AS claim_expires_at, c.released_at AS claim_released_at,
            (c.expires_at <= now()) AS lease_expired
     FROM review_attempts a
     JOIN mission_claims c ON c.id = a.claim_id
     ${where}
     ${order}
     LIMIT ${push(limit + 1)} OFFSET ${push(offset)}`,
    params,
  );
  const hasMore = res.rows.length > limit;
  const rows = res.rows.slice(0, limit).map((row) => ({
    ...buildReviewSession(row),
    claimExpiresAt: iso(row.claim_expires_at),
    claimReleasedAt: iso(row.claim_released_at),
    leaseExpired: Boolean(row.lease_expired),
  }));
  return { reviewSessions: rows, hasMore };
}

// ---------------------------------------------------------------------------
// review-outcome (§6.2)
// ---------------------------------------------------------------------------

export async function recordReviewOutcome(
  pool: Pool,
  claimId: number,
  body: {
    outcome: 'tech_error' | 'timeout' | 'superseded';
    code: string;
    detail?: string;
    budget?: ReviewActualBudget;
  },
  clientId: string,
): Promise<Record<string, unknown>> {
  return inTransaction(pool, async (client) => {
    const claimRes = await client.query<ClaimRecord>(
      'SELECT * FROM mission_claims WHERE id = $1 FOR UPDATE',
      [claimId],
    );
    const claim = claimRes.rows[0];
    if (!claim) throw new ReviewError(404, 'not_found', { claimId });
    if (claim.released_at !== null) throw new ReviewError(409, 'claim_already_released', { claimId });
    if (claim.client_id !== clientId) throw new ReviewError(403, 'claim_not_owned', { claimId });
    if (new Date(claim.expires_at).getTime() <= Date.now()) {
      throw new ReviewError(409, 'claim_expired', { claimId });
    }
    const runRes = await client.query<RunRecord>(
      'SELECT id, mission_id, purpose FROM execution_runs WHERE id = $1 FOR UPDATE',
      [claim.run_id],
    );
    const run = runRes.rows[0];
    if (!run || run.purpose !== 'independent_review') {
      throw new ReviewError(409, 'review_run_required', { missionId: claim.mission_id, runId: claim.run_id });
    }
    const attempt = await lockAttemptByClaim(client, claimId);
    if (!attempt) throw new ReviewError(409, 'review_attempt_missing', { claimId });
    if (attempt.finished_at !== null) throw terminalError(attempt);

    const state = REVIEW_OUTCOME_TO_STATE[body.outcome];
    if (body.outcome === 'timeout' && attempt.state !== 'PROMPT_SENT') {
      throw new ReviewError(409, 'review_attempt_state', { state: attempt.state, requested: 'TIMED_OUT' });
    }

    let validation: ReturnType<typeof validateActualBudget> | null = null;
    if (body.budget) {
      validation = validateActualBudget(body.budget);
      if (!validation.ok) {
        throw new ReviewError(409, 'review_budget_invalid', {
          reason: 'cost_mismatch',
          reportedUsd: validation.reportedUsd,
          computedUsd: validation.computedUsd,
        });
      }
    }

    const reserved = round6(Number(attempt.reserved_cost_usd));
    const actual = validation ? validation.costUsd : reserved;
    const costSource = validation ? 'calculated_from_tokens' : 'reservation_conservative';

    const updated = await client.query<ReviewAttemptRow>(
      `UPDATE review_attempts
       SET state = $2::review_attempt_state,
           outcome_code = $3,
           outcome_detail = $4,
           finished_at = now(),
           input_tokens = $5,
           output_tokens = $6,
           reasoning_tokens = $7,
           cache_read_tokens = $8,
           cache_write_tokens = $9,
           cost_usd = $10,
           cost_computed_usd = $11,
           cost_source = $12,
           pricing_json = $13::jsonb
       WHERE id = $1
       RETURNING *`,
      [
        attempt.id,
        state,
        body.code,
        body.detail ?? null,
        body.budget ? body.budget.inputTokens : null,
        body.budget ? body.budget.outputTokens : null,
        body.budget ? body.budget.reasoningTokens : null,
        body.budget ? body.budget.cacheReadTokens : null,
        body.budget ? body.budget.cacheWriteTokens : null,
        actual,
        validation ? validation.computedUsd : null,
        costSource,
        body.budget
          ? JSON.stringify({
              ...body.budget.pricing,
              ...(body.budget.providerReportedCostUsd !== undefined
                ? { providerReportedCostUsd: body.budget.providerReportedCostUsd }
                : {}),
            })
          : null,
      ],
    );
    await client.query(
      `UPDATE review_budget_days
       SET reserved_usd = reserved_usd - $2,
           spent_usd = spent_usd + $3,
           updated_at = now()
       WHERE day = $1`,
      [dateOnly(attempt.budget_day), reserved, actual],
    );

    const missionPayload = {
      attemptId: attempt.id,
      claimId: attempt.claim_id,
      outcome: body.outcome,
      code: body.code,
      state,
      costUsd: actual,
      costSource,
    };
    await client.query(
      `INSERT INTO mission_events(mission_id, actor, kind, payload)
       VALUES ($1, $2, 'review.attempt_closed', $3::jsonb)`,
      [attempt.mission_id, clientId, JSON.stringify(missionPayload)],
    );
    await client.query(
      `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
       VALUES ($1, $2, $2, 'review.attempt_closed', $3::jsonb)`,
      [
        attempt.run_id,
        clientId,
        JSON.stringify({ attemptId: attempt.id, outcome: body.outcome, code: body.code }),
      ],
    );
    return buildReviewSession(updated.rows[0]);
  });
}

// ---------------------------------------------------------------------------
// releaseClaim : garde verdict + fermeture d'incident (§6.4)
// ---------------------------------------------------------------------------

export async function guardAndCloseAttemptOnRelease(
  client: PoolClient,
  claim: ClaimRecord,
  run: RunRecord,
  clientId: string,
  reason: 'completed' | 'failed' | 'abandoned',
): Promise<void> {
  if (run.purpose !== 'independent_review') return;
  const attempt = await lockAttemptByClaim(client, claim.id);
  if (!attempt) return;
  if (reason === 'completed') {
    if (attempt.state !== 'VERDICT_RECORDED') {
      throw new ReviewError(409, 'review_verdict_required', {
        claimId: claim.id,
        attemptState: attempt.state,
      });
    }
    return;
  }
  if (attempt.finished_at === null) {
    const leaseExpired = new Date(claim.expires_at).getTime() <= Date.now();
    const code = leaseExpired ? 'lease_expired' : `claim_released_${reason}`;
    await closeOpenAttempt(client, attempt, clientId, code);
  }
}

// ---------------------------------------------------------------------------
// Budget : lecture (§7.5)
// ---------------------------------------------------------------------------

export async function getReviewBudget(
  pool: Pool,
  day?: string,
): Promise<Record<string, unknown>> {
  const config = reviewBudgetConfig();
  let targetDay = day;
  if (!targetDay) {
    const res = await pool.query<{ day: string }>(
      `SELECT to_char(now() AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS day`,
    );
    targetDay = res.rows[0].day;
  }
  const res = await pool.query<{
    cap_usd: string | number;
    reserved_usd: string | number;
    spent_usd: string | number;
    updated_at: Date;
  }>('SELECT cap_usd, reserved_usd, spent_usd, updated_at FROM review_budget_days WHERE day = $1::date', [
    targetDay,
  ]);
  const row = res.rows[0];
  if (!row) {
    const cap = round6(config.dailyBudgetUsd);
    return {
      day: targetDay,
      capUsd: cap,
      maxReservationUsd: round6(config.maxReservationUsd),
      reservedUsd: 0,
      spentUsd: 0,
      remainingUsd: cap,
      updatedAt: null,
    };
  }
  const capUsd = round6(Number(row.cap_usd));
  const reservedUsd = round6(Number(row.reserved_usd));
  const spentUsd = round6(Number(row.spent_usd));
  return {
    day: targetDay,
    capUsd,
    maxReservationUsd: round6(config.maxReservationUsd),
    reservedUsd,
    spentUsd,
    remainingUsd: round6(capUsd - reservedUsd - spentUsd),
    updatedAt: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Rapport de revue (§8.4)
// ---------------------------------------------------------------------------

function reviewsReportFromSummary(
  summary: { id: number; content?: string; metadata_json: Record<string, unknown> | null },
  current: CurrentAuthorRun | null,
  includeContent: boolean,
): ReviewReport {
  const m = summary.metadata_json ?? {};
  const reviewedRunId = Number(m.reviewedRunId);
  const reviewedRevision = String(m.reviewedRevision ?? '');
  const isCurrent =
    current !== null &&
    reviewedRunId === current.author_run_id &&
    reviewedRevision === current.revision_key;
  const budget = (m.budget as Record<string, unknown>) ?? {};
  const report: ReviewReport = {
    reportId: summary.id,
    missionId: Number(m.missionId),
    reviewedRunId,
    reviewerRunId: Number(m.reviewerRunId),
    reviewerClientId: String(m.reviewerClientId),
    reviewedRunClientId: (m.reviewedRunClientId as string | null) ?? null,
    attemptId: Number(m.attemptId),
    verdict: String(m.verdict),
    reviewState: String(m.reviewState),
    reviewedRevision,
    session: String(m.session),
    contentSha256: String(m.contentSha256),
    findings: (m.findings as unknown[]) ?? [],
    proofs: (m.proofs as unknown[]) ?? [],
    evidenceIds: (m.evidenceIds as number[]) ?? [],
    scope: m.scope,
    budget,
    budgetEvidenceId: (budget.evidenceId as number | undefined) ?? (m.budgetEvidenceId as number | undefined) ?? null,
    budgetDay: (budget.budgetDay as string | undefined) ?? null,
    reviewCompletedAt: String(m.recordedAt),
    isCurrent,
    currentAuthorRunId: current?.author_run_id ?? null,
    currentRevision: current?.revision_key ?? null,
    supersededBy: isCurrent
      ? null
      : { authorRunId: current?.author_run_id ?? null, revision: current?.revision_key ?? null },
  };
  if (m.approvedScope !== undefined) report.approvedScope = m.approvedScope;
  if (includeContent && summary.content !== undefined) report.content = summary.content;
  return report;
}

export async function recordReviewReport(
  pool: Pool,
  missionId: number,
  body: ReviewReportBody,
  clientId: string,
): Promise<{ reviewReport: ReviewReport }> {
  return inTransaction(pool, async (client) => {
    // 1. mission
    const missionRes = await client.query<MissionRecord>(
      'SELECT id, status FROM missions WHERE id = $1 FOR UPDATE',
      [missionId],
    );
    const mission = missionRes.rows[0];
    if (!mission) throw new ReviewError(404, 'not_found', { missionId });
    if (mission.status !== 'review') {
      throw new ReviewError(409, 'mission_not_in_review', { missionId, status: mission.status });
    }

    // 2. claim ouvert
    const claimRes = await client.query<ClaimRecord>(
      `SELECT * FROM mission_claims
       WHERE mission_id = $1 AND released_at IS NULL
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [missionId],
    );
    const claim = claimRes.rows[0];
    if (!claim) throw new ReviewError(409, 'claim_required', { missionId });
    if (claim.client_id !== clientId) throw new ReviewError(403, 'claim_not_owned', { claimId: claim.id });
    if (new Date(claim.expires_at).getTime() <= Date.now()) {
      throw new ReviewError(409, 'claim_expired', { claimId: claim.id });
    }

    // 3. run reviewer
    const runRes = await client.query<RunRecord>(
      'SELECT id, mission_id, client_id, purpose, status FROM execution_runs WHERE id = $1 FOR UPDATE',
      [claim.run_id],
    );
    const run = runRes.rows[0];
    if (!run || run.purpose !== 'independent_review') {
      throw new ReviewError(409, 'review_run_required', { missionId, runId: claim.run_id });
    }
    if (run.status === 'COMPLETED' || run.status === 'FAILED') {
      throw new ReviewError(409, 'claim_expired', { claimId: claim.id });
    }

    // 4. tentative
    const attempt = await lockAttemptByClaim(client, claim.id);
    if (!attempt) throw new ReviewError(409, 'review_attempt_missing', { claimId: claim.id });
    if (attempt.state !== 'PROMPT_SENT') {
      if (attempt.state === 'VERDICT_RECORDED') {
        const already = await findReviewReportForRun(client, missionId, body.reviewedRunId);
        if (already) {
          throw new ReviewError(409, 'review_already_recorded', {
            reviewedRunId: body.reviewedRunId,
            reviewReportId: already.id,
          });
        }
      }
      throw new ReviewError(409, 'review_attempt_state', {
        state: attempt.state,
        expected: 'PROMPT_SENT',
      });
    }
    if (attempt.opencode_session_id !== body.session) {
      throw new ReviewError(409, 'review_session_mismatch', {
        expectedSession: attempt.opencode_session_id,
      });
    }

    // 5. fraîcheur
    const current = await getCurrentAuthorRun(client, missionId);
    if (!current || body.reviewedRunId !== current.author_run_id) {
      throw new ReviewError(409, 'reviewed_run_superseded', {
        reviewedRunId: body.reviewedRunId,
        currentAuthorRunId: current?.author_run_id ?? null,
      });
    }
    if (body.reviewedRevision !== current.revision_key) {
      throw new ReviewError(409, 'reviewed_revision_mismatch', {
        reviewedRevision: body.reviewedRevision,
        currentRevision: current.revision_key,
      });
    }
    if (current.status !== 'COMPLETED') {
      throw new ReviewError(409, 'reviewed_run_not_completed', {
        reviewedRunId: body.reviewedRunId,
        status: current.status,
      });
    }
    if (attempt.author_run_id !== body.reviewedRunId || attempt.revision_key !== body.reviewedRevision) {
      if (attempt.author_run_id !== body.reviewedRunId) {
        throw new ReviewError(409, 'reviewed_run_superseded', {
          reviewedRunId: body.reviewedRunId,
          currentAuthorRunId: current.author_run_id,
        });
      }
      throw new ReviewError(409, 'reviewed_revision_mismatch', {
        reviewedRevision: body.reviewedRevision,
        currentRevision: current.revision_key,
      });
    }

    // 6. run relu
    const reviewedRes = await client.query<RunRecord>(
      'SELECT id, mission_id, client_id, purpose, status FROM execution_runs WHERE id = $1 FOR UPDATE',
      [body.reviewedRunId],
    );
    const reviewed = reviewedRes.rows[0];
    if (!reviewed) throw new ReviewError(404, 'reviewed_run_not_found', { reviewedRunId: body.reviewedRunId });
    if (reviewed.mission_id !== missionId) {
      throw new ReviewError(409, 'reviewed_run_other_mission', {
        reviewedRunId: body.reviewedRunId,
        missionId,
      });
    }
    if (reviewed.client_id === clientId || reviewed.id === run.id) {
      throw new ReviewError(409, 'self_review', {
        missionId,
        reviewedRunId: body.reviewedRunId,
        clientId,
      });
    }
    if (reviewed.purpose === 'independent_review') {
      throw new ReviewError(409, 'invalid_review_target', {
        reviewedRunId: body.reviewedRunId,
        purpose: reviewed.purpose,
      });
    }

    // 7. unicité
    const existing = await findReviewReportForRun(client, missionId, body.reviewedRunId);
    if (existing) {
      throw new ReviewError(409, 'review_already_recorded', {
        reviewedRunId: body.reviewedRunId,
        reviewReportId: existing.id,
      });
    }

    // 8. plafond verdicts
    const counters = await getAttemptCounters(client, missionId, current.revision_key);
    if (counters.verdicts >= REVIEW_MAX_VERDICTS_PER_REVISION) {
      throw new ReviewError(409, 'review_attempts_exhausted', {
        reason: 'verdict_limit_reached',
        verdicts: counters.verdicts,
        technicalFailures: counters.technicalFailures,
        timeouts: counters.timeouts,
      });
    }

    // 9. règles métier + budget (avant toute écriture)
    const scopeCheck = validateReviewScope(body);
    if (!scopeCheck.ok) throw new ReviewError(409, 'review_report_invalid', scopeCheck.payload);
    const budgetCheck = validateActualBudget(body.budget);
    if (!budgetCheck.ok) {
      throw new ReviewError(409, 'review_budget_invalid', {
        reason: 'cost_mismatch',
        reportedUsd: budgetCheck.reportedUsd,
        computedUsd: budgetCheck.computedUsd,
      });
    }

    const reviewState = VERDICT_TO_REVIEW_STATE[body.verdict as ReviewVerdict];
    const contentSha256 = createHash('sha256').update(body.content, 'utf8').digest('hex');
    const budgetDay = dateOnly(attempt.budget_day);
    const reserved = round6(Number(attempt.reserved_cost_usd));
    const recordedAt = new Date().toISOString();

    const pricingJson = {
      ...body.budget.pricing,
      ...(body.budget.providerReportedCostUsd !== undefined
        ? { providerReportedCostUsd: body.budget.providerReportedCostUsd }
        : {}),
    };

    // 10. résumé (métadonnées complètes ; evidenceIds complétés après insertion)
    const initialMetadata: Record<string, unknown> = {
      schemaVersion: REVIEW_REPORT_SCHEMA_VERSION,
      missionId,
      reviewedRunId: body.reviewedRunId,
      reviewedRunClientId: reviewed.client_id,
      reviewerRunId: run.id,
      reviewerClientId: clientId,
      attemptId: attempt.id,
      verdict: body.verdict,
      reviewState,
      reviewedRevision: body.reviewedRevision,
      currentAuthorRunId: current.author_run_id,
      currentRevision: current.revision_key,
      session: body.session,
      contentSha256,
      findings: body.findings,
      proofs: body.proofs.map((p) => ({ ...p })),
      scope: body.scope,
      ...(body.approvedScope !== undefined ? { approvedScope: body.approvedScope } : {}),
      budget: {
        inputTokens: body.budget.inputTokens,
        outputTokens: body.budget.outputTokens,
        reasoningTokens: body.budget.reasoningTokens,
        cacheReadTokens: body.budget.cacheReadTokens,
        cacheWriteTokens: body.budget.cacheWriteTokens,
        costUsd: budgetCheck.costUsd,
        costSource: 'calculated_from_tokens',
        costComputedUsd: budgetCheck.computedUsd,
        ...(body.budget.providerReportedCostUsd !== undefined
          ? { providerReportedCostUsd: body.budget.providerReportedCostUsd }
          : {}),
        pricing: body.budget.pricing,
        budgetDay,
        reservedCostUsd: reserved,
      },
      recordedAt,
    };

    let summary;
    try {
      const inserted = await client.query<{
        id: number;
        content: string;
        metadata_json: Record<string, unknown>;
      }>(
        `INSERT INTO summaries(run_id, type, content, metadata_json, actor, client_id)
         VALUES ($1, 'review_report'::summary_type, $2, $3::jsonb, $4, $4)
         RETURNING id, content, metadata_json`,
        [run.id, body.content, JSON.stringify(initialMetadata), clientId],
      );
      summary = inserted.rows[0];
    } catch (error) {
      const pgError = error as { code?: string; constraint?: string };
      if (pgError?.code === '23505') {
        const race = await findReviewReportForRun(client, missionId, body.reviewedRunId);
        throw new ReviewError(409, 'review_already_recorded', {
          reviewedRunId: body.reviewedRunId,
          reviewReportId: race?.id ?? null,
        });
      }
      throw error;
    }

    // 11. preuves
    const evidenceIds: number[] = [];
    const storedProofs: Array<Record<string, unknown>> = [];
    for (const proof of body.proofs) {
      const sourceType = proofSourceType(proof.kind);
      const meta: Record<string, unknown> = {
        reviewReportId: summary.id,
        reviewedRunId: body.reviewedRunId,
        proofId: proof.id,
        sha256: proof.sha256,
        session: body.session,
      };
      if (sourceType) meta.source_type = sourceType;
      const ev = await client.query<{ id: number }>(
        `INSERT INTO evidence(run_id, kind, label, uri, metadata_json)
         VALUES ($1, 'review_proof', $2, $3, $4::jsonb)
         RETURNING id`,
        [run.id, proof.label, proof.uri, JSON.stringify(meta)],
      );
      const evidenceId = ev.rows[0].id;
      evidenceIds.push(evidenceId);
      storedProofs.push({ ...proof, evidenceId });
      await client.query(
        `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
         VALUES ($1, $2, $2, 'run.evidence_recorded', $3::jsonb)`,
        [
          run.id,
          clientId,
          JSON.stringify({ evidenceId, kind: 'review_proof', uri: proof.uri, proofId: proof.id }),
        ],
      );
    }

    // 12. preuve budget automatique
    const budgetUri = `missionhub://review-attempts/${attempt.id}/budget`;
    const budgetMeta: Record<string, unknown> = {
      reviewReportId: summary.id,
      attemptId: attempt.id,
      reviewedRunId: body.reviewedRunId,
      budgetDay,
      reservedCostUsd: reserved,
      inputTokens: body.budget.inputTokens,
      outputTokens: body.budget.outputTokens,
      reasoningTokens: body.budget.reasoningTokens,
      cacheReadTokens: body.budget.cacheReadTokens,
      cacheWriteTokens: body.budget.cacheWriteTokens,
      costUsd: budgetCheck.costUsd,
      costComputedUsd: budgetCheck.computedUsd,
      costSource: 'calculated_from_tokens',
      ...(body.budget.providerReportedCostUsd !== undefined
        ? { providerReportedCostUsd: body.budget.providerReportedCostUsd }
        : {}),
      pricing: body.budget.pricing,
      source_type: 'observed_runtime',
    };
    const budgetEv = await client.query<{ id: number }>(
      `INSERT INTO evidence(run_id, kind, label, uri, metadata_json)
       VALUES ($1, 'review_budget', 'Budget de revue (tokens et coût calculé)', $2, $3::jsonb)
       RETURNING id`,
      [run.id, budgetUri, JSON.stringify(budgetMeta)],
    );
    const budgetEvidenceId = budgetEv.rows[0].id;
    evidenceIds.push(budgetEvidenceId);
    await client.query(
      `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
       VALUES ($1, $2, $2, 'run.evidence_recorded', $3::jsonb)`,
      [
        run.id,
        clientId,
        JSON.stringify({ evidenceId: budgetEvidenceId, kind: 'review_budget', uri: budgetUri }),
      ],
    );

    const finalMetadata: Record<string, unknown> = {
      ...initialMetadata,
      proofs: storedProofs,
      evidenceIds,
      budget: { ...(initialMetadata.budget as Record<string, unknown>), evidenceId: budgetEvidenceId },
      budgetEvidenceId,
      budgetDay,
    };
    const updatedSummary = await client.query<{
      id: number;
      content: string;
      metadata_json: Record<string, unknown>;
    }>(
      'UPDATE summaries SET metadata_json = $2::jsonb WHERE id = $1 RETURNING id, content, metadata_json',
      [summary.id, JSON.stringify(finalMetadata)],
    );
    summary = updatedSummary.rows[0];

    // 13. tentative
    await client.query(
      `UPDATE review_attempts
       SET state = 'VERDICT_RECORDED',
           verdict = $2,
           finished_at = now(),
           input_tokens = $3,
           output_tokens = $4,
           reasoning_tokens = $5,
           cache_read_tokens = $6,
           cache_write_tokens = $7,
           cost_usd = $8,
           cost_computed_usd = $9,
           cost_source = 'calculated_from_tokens',
           pricing_json = $10::jsonb
       WHERE id = $1`,
      [
        attempt.id,
        body.verdict,
        body.budget.inputTokens,
        body.budget.outputTokens,
        body.budget.reasoningTokens,
        body.budget.cacheReadTokens,
        body.budget.cacheWriteTokens,
        budgetCheck.costUsd,
        budgetCheck.computedUsd,
        JSON.stringify(pricingJson),
      ],
    );
    await client.query(
      `UPDATE review_budget_days
       SET reserved_usd = reserved_usd - $2,
           spent_usd = spent_usd + $3,
           updated_at = now()
       WHERE day = $1`,
      [budgetDay, reserved, budgetCheck.costUsd],
    );

    // 14. run reviewer
    await client.query('UPDATE execution_runs SET review_state = $2::review_state WHERE id = $1', [
      run.id,
      reviewState,
    ]);

    // 15. événements
    await client.query(
      `INSERT INTO execution_events(run_id, actor, client_id, kind, payload_json)
       VALUES ($1, $2, $2, 'run.summary_recorded', $3::jsonb)`,
      [
        run.id,
        clientId,
        JSON.stringify({ summaryId: summary.id, type: 'review_report', verdict: body.verdict, reviewState }),
      ],
    );
    await client.query(
      `INSERT INTO mission_events(mission_id, actor, kind, payload)
       VALUES ($1, $2, 'review.report_recorded', $3::jsonb)`,
      [
        missionId,
        clientId,
        JSON.stringify({
          reviewReportId: summary.id,
          verdict: body.verdict,
          reviewState,
          reviewedRunId: body.reviewedRunId,
          reviewedRevision: body.reviewedRevision,
          reviewerRunId: run.id,
          reviewerClientId: clientId,
          attemptId: attempt.id,
          session: body.session,
          costUsd: budgetCheck.costUsd,
          budgetDay,
        }),
      ],
    );

    // 16. réponse
    const reviewReport = reviewsReportFromSummary(summary, current, false);
    return { reviewReport };
  });
}

export async function getReviewReport(
  pool: Pool,
  reportId: number,
): Promise<{ reviewReport: ReviewReport } | null> {
  const res = await pool.query<{
    id: number;
    content: string;
    metadata_json: Record<string, unknown> | null;
    mission_id: number;
  }>(
    `SELECT s.id, s.content, s.metadata_json, r.mission_id
     FROM summaries s JOIN execution_runs r ON r.id = s.run_id
     WHERE s.id = $1 AND s.type = 'review_report'::summary_type`,
    [reportId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const client = await pool.connect();
  try {
    const current = await getCurrentAuthorRun(client, row.mission_id);
    return { reviewReport: reviewsReportFromSummary(row, current, true) };
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// updateRunStatus : revision (§3.5)
// ---------------------------------------------------------------------------

export class RevisionImmutableError extends Error {
  constructor(
    readonly runId: number,
    readonly revision: string,
  ) {
    super('revision_immutable');
    this.name = 'RevisionImmutableError';
  }
}

export function resolveRevisionUpdate(
  runId: number,
  current: string | null,
  requested: string | null | undefined,
): { apply: boolean; value: string | null; revised: boolean } {
  if (requested === undefined) return { apply: false, value: current, revised: false };
  if (requested === current) return { apply: false, value: current, revised: false };
  if (current === null) return { apply: true, value: requested, revised: true };
  throw new RevisionImmutableError(runId, current);
}

// ---------------------------------------------------------------------------
// addSummary : types réservés (§8.8)
// ---------------------------------------------------------------------------

export const RESERVED_SUMMARY_TYPES = ['review_report', 'reviewer_validated'] as const;

export class SummaryTypeReservedError extends Error {
  readonly use = REVIEW_REPORT_USE;
  constructor(readonly type: string) {
    super('summary_type_reserved');
    this.name = 'SummaryTypeReservedError';
  }
}
