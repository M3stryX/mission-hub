/**
 * Contrat v3.5 — revue indépendante (`review_report`).
 *
 * Schémas Zod partagés REST/MCP et fonctions pures (configuration budget,
 * backoff exponentiel, calcul du coût réel, règles de périmètre §8.3).
 * Aucune dépendance à la base ici : testable unitairement.
 */
import * as z from 'zod/v4';

export const REVIEW_REPORT_SCHEMA_VERSION = 'review_report/v1';

export const REVIEW_MAX_VERDICTS_PER_REVISION = 3;
export const REVIEW_MAX_INCIDENTS_PER_REVISION = 3;
export const REVIEW_BACKOFF_BASE_SECONDS = 300;
export const REVIEW_BACKOFF_MAX_SECONDS = 3600;

export const DEFAULT_REVIEW_DAILY_BUDGET_USD = 5.0;
export const REVIEW_MAX_RESERVATION_USD = 0.6;

export const REVIEW_DAILY_BUDGET_ENV = 'MISSION_HUB_REVIEW_DAILY_BUDGET_USD';
export const REVIEW_MAX_RESERVATION_ENV = 'MISSION_HUB_REVIEW_MAX_RESERVATION_USD';

export const REVIEW_REPORT_USE = 'POST /api/v1/missions/:id/review-report';

/** Arrondi au millionième (NUMERIC(12,6)). */
export function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e6) / 1e6;
}

function envNumber(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive number`);
  }
  return parsed;
}

export interface ReviewBudgetConfig {
  dailyBudgetUsd: number;
  maxReservationUsd: number;
}

/** Configuration budget, lue à chaque opération (défauts 5,00 $/jour, 0,60 $/revue). */
export function reviewBudgetConfig(
  env: Record<string, string | undefined> = process.env,
): ReviewBudgetConfig {
  return {
    dailyBudgetUsd: envNumber(env, REVIEW_DAILY_BUDGET_ENV, DEFAULT_REVIEW_DAILY_BUDGET_USD),
    maxReservationUsd: envNumber(env, REVIEW_MAX_RESERVATION_ENV, REVIEW_MAX_RESERVATION_USD),
  };
}

/** Backoff exponentiel : 300, 600, 1200, 2400, 3600 (plafond). */
export function reviewBackoffSeconds(consecutiveIncidents: number): number {
  if (consecutiveIncidents <= 0) return 0;
  const raw = REVIEW_BACKOFF_BASE_SECONDS * 2 ** (consecutiveIncidents - 1);
  return Math.min(raw, REVIEW_BACKOFF_MAX_SECONDS);
}

// ---------------------------------------------------------------------------
// Schémas (§5.1, §6.2, §7.2, §7.3, §8.2)
// ---------------------------------------------------------------------------

export const reviewBudgetReservationSchema = z
  .object({
    reservedCostUsd: z.number().positive(),
  })
  .strict();

export const reviewSessionBodySchema = z
  .object({
    session: z.string().min(1).max(200),
    state: z.enum(['SESSION_RECORDED', 'PROMPT_SENT']),
    promptSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const reviewPricingSchema = z
  .object({
    source: z.string().min(1).max(200),
    retrievedAt: z.string().min(1).max(64),
    model: z.string().min(1).max(200),
    provider: z.string().min(1).max(200).optional(),
    ratesPerMillion: z
      .object({
        input: z.number().min(0),
        output: z.number().min(0),
        reasoning: z.number().min(0).default(0),
        cacheRead: z.number().min(0).default(0),
        cacheWrite: z.number().min(0).default(0),
      })
      .strict(),
  })
  .strict();

export const reviewActualBudgetSchema = z
  .object({
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    reasoningTokens: z.number().int().min(0).default(0),
    cacheReadTokens: z.number().int().min(0).default(0),
    cacheWriteTokens: z.number().int().min(0).default(0),
    costUsd: z.number().min(0).max(1000),
    costSource: z.literal('calculated_from_tokens'),
    providerReportedCostUsd: z.number().min(0).max(1000).optional(),
    pricing: reviewPricingSchema,
  })
  .strict();

export type ReviewActualBudget = z.infer<typeof reviewActualBudgetSchema>;
export type ReviewActualBudgetInput = Omit<ReviewActualBudget, 'reasoningTokens'> & {
  reasoningTokens?: number;
};

export const reviewOutcomeBodySchema = z
  .object({
    outcome: z.enum(['tech_error', 'timeout', 'superseded']),
    code: z.string().min(1).max(80),
    detail: z.string().max(4000).optional(),
    budget: reviewActualBudgetSchema.optional(),
  })
  .strict();


/** Coût calculé à 5 termes (dont raisonnement) en USD. */
export function computeReviewCost(
  budget: Pick<
    ReviewActualBudgetInput,
    'inputTokens' | 'outputTokens' | 'reasoningTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'pricing'
  >,
): number {
  const r = budget.pricing.ratesPerMillion;
  return (
    (budget.inputTokens * r.input +
      budget.outputTokens * r.output +
      (budget.reasoningTokens ?? 0) * (r.reasoning ?? 0) +
      (budget.cacheReadTokens ?? 0) * (r.cacheRead ?? 0) +
      (budget.cacheWriteTokens ?? 0) * (r.cacheWrite ?? 0)) /
    1_000_000
  );
}

export type ActualBudgetValidation =
  | { ok: true; computedUsd: number; costUsd: number }
  | { ok: false; reportedUsd: number; computedUsd: number };

/** Validation arithmétique §7.3 : tolérance max(0.0001, 0.005 × computed). */
export function validateActualBudget(budget: ReviewActualBudgetInput): ActualBudgetValidation {
  const computed = computeReviewCost(budget);
  const tolerance = Math.max(0.0001, 0.005 * computed);
  if (Math.abs(budget.costUsd - computed) > tolerance) {
    return { ok: false, reportedUsd: round6(budget.costUsd), computedUsd: round6(computed) };
  }
  return { ok: true, computedUsd: round6(computed), costUsd: round6(budget.costUsd) };
}

export const reviewVerdictSchema = z.enum(['APPROVED', 'CHANGES_REQUIRED', 'NEEDS_HUMAN']);
export const reviewFindingSeveritySchema = z.enum(['blocking', 'major', 'minor', 'info']);
export const reviewProofKindSchema = z.enum(['session_trace', 'command_output', 'file', 'diff', 'url']);
export const reviewRevisionSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|(?:sha256:)?[0-9a-f]{64}|run:[1-9][0-9]*)$/);
export const reviewScopeAreaNameSchema = z.enum([
  'codeConformity',
  'tests',
  'runtime',
  'acceptanceCriteria',
]);
export const reviewScopeResultSchema = z.enum(['pass', 'fail', 'not_verified', 'not_applicable']);

export const REVIEW_SCOPE_AREAS = [
  'codeConformity',
  'tests',
  'runtime',
  'acceptanceCriteria',
] as const;

export const reviewProofSchema = z
  .object({
    id: z.string().min(1).max(32),
    kind: reviewProofKindSchema,
    label: z.string().min(1).max(300),
    uri: z.string().min(1).max(2000),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const reviewFindingSchema = z
  .object({
    id: z.string().min(1).max(32),
    severity: reviewFindingSeveritySchema,
    title: z.string().min(1).max(500),
    detail: z.string().max(8000).optional(),
    proofIds: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const reviewScopeAreaSchema = z
  .object({
    result: reviewScopeResultSchema,
    summary: z.string().min(1).max(4000),
    proofIds: z.array(z.string().min(1)).max(50).default([]),
  })
  .strict();

export const reviewScopeSchema = z
  .object({
    codeConformity: reviewScopeAreaSchema,
    tests: reviewScopeAreaSchema,
    runtime: reviewScopeAreaSchema,
    acceptanceCriteria: reviewScopeAreaSchema,
    excluded: z.array(z.string().min(1).max(500)).max(50).default([]),
  })
  .strict();

export const approvedScopeSchema = z
  .object({
    areas: z.array(reviewScopeAreaNameSchema).min(1),
    statements: z.array(z.string().min(1).max(500)).min(1),
    excluded: z.array(z.string().min(1).max(500)).min(1),
    excludedAreas: z.array(reviewScopeAreaNameSchema),
  })
  .strict();

export const reviewReportBodySchema = z
  .object({
    reviewedRunId: z.number().int().positive(),
    verdict: reviewVerdictSchema,
    reviewedRevision: reviewRevisionSchema,
    session: z.string().min(1).max(200),
    content: z.string().min(1).max(100000),
    findings: z.array(reviewFindingSchema).max(200),
    proofs: z.array(reviewProofSchema).min(1).max(100),
    scope: reviewScopeSchema,
    approvedScope: approvedScopeSchema.optional(),
    budget: reviewActualBudgetSchema,
  })
  .strict();

export type ReviewReportBody = z.infer<typeof reviewReportBodySchema>;
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

export const VERDICT_TO_REVIEW_STATE: Record<ReviewVerdict, 'APPROVED' | 'REJECTED' | 'PENDING_APPROVAL'> = {
  APPROVED: 'APPROVED',
  CHANGES_REQUIRED: 'REJECTED',
  NEEDS_HUMAN: 'PENDING_APPROVAL',
};

export const REVIEW_SESSION_STATES = [
  'CLAIMED',
  'SESSION_RECORDED',
  'PROMPT_SENT',
  'VERDICT_RECORDED',
  'TECH_ERROR',
  'TIMED_OUT',
  'SUPERSEDED',
] as const;
export const reviewAttemptStateSchema = z.enum(REVIEW_SESSION_STATES);

export const reviewDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  });

export const REVIEW_OUTCOMES = ['tech_error', 'timeout', 'superseded'] as const;
export const REVIEW_OUTCOME_TO_STATE = {
  tech_error: 'TECH_ERROR',
  timeout: 'TIMED_OUT',
  superseded: 'SUPERSEDED',
} as const;

export interface ReviewInvalid {
  ok: false;
  payload: Record<string, unknown>;
}

/**
 * Règles métier §8.3 (hors Zod). Renvoie `{ok:true}` ou la charge utile de
 * `review_report_invalid`.
 */
export function validateReviewScope(body: ReviewReportBody): { ok: true } | ReviewInvalid {
  const proofIds = new Set(body.proofs.map((p) => p.id));

  for (const area of REVIEW_SCOPE_AREAS) {
    const zone = body.scope[area];
    for (const id of zone.proofIds) {
      if (!proofIds.has(id)) {
        return { ok: false, payload: { reason: 'unknown_proof_id', proofId: id, area } };
      }
    }
    if ((zone.result === 'pass' || zone.result === 'fail') && zone.proofIds.length === 0) {
      return { ok: false, payload: { reason: 'proof_required_for_result', area } };
    }
  }

  for (const finding of body.findings) {
    for (const id of finding.proofIds) {
      if (!proofIds.has(id)) {
        return {
          ok: false,
          payload: { reason: 'unknown_proof_id', proofId: id, findingId: finding.id },
        };
      }
    }
  }

  if (body.verdict === 'APPROVED') {
    for (const area of REVIEW_SCOPE_AREAS) {
      if (body.scope[area].result === 'fail') {
        return { ok: false, payload: { reason: 'approved_scope_has_fail', area } };
      }
    }
    if (!body.approvedScope) {
      return { ok: false, payload: { reason: 'approved_scope_required' } };
    }
    if (body.findings.some((f) => f.severity === 'blocking')) {
      return { ok: false, payload: { reason: 'blocking_finding_contradicts_approved' } };
    }

    const approved = body.approvedScope;
    const seen = new Set<string>();
    for (const area of approved.areas) {
      if (seen.has(area)) {
        return { ok: false, payload: { reason: 'approved_scope_invalid', detail: 'duplicate_area' } };
      }
      seen.add(area);
      if (body.scope[area].result !== 'pass') {
        return { ok: false, payload: { reason: 'approved_area_not_passed', area } };
      }
    }

    const excludedSeen = new Set<string>();
    for (const area of approved.excludedAreas) {
      if (excludedSeen.has(area)) {
        return { ok: false, payload: { reason: 'approved_scope_invalid', detail: 'duplicate_area' } };
      }
      excludedSeen.add(area);
    }

    const expectedExcluded = REVIEW_SCOPE_AREAS.filter((a) => !seen.has(a));
    const missing = expectedExcluded.filter((a) => !excludedSeen.has(a));
    const unexpected = [...excludedSeen].filter((a) => !expectedExcluded.includes(a as never));
    if (missing.length > 0 || unexpected.length > 0) {
      return {
        ok: false,
        payload: { reason: 'approved_excluded_areas_mismatch', missing, unexpected },
      };
    }
    return { ok: true };
  }

  if (body.approvedScope) {
    return { ok: false, payload: { reason: 'approved_scope_not_allowed' } };
  }
  if (body.verdict === 'CHANGES_REQUIRED' && body.findings.length === 0) {
    return { ok: false, payload: { reason: 'findings_required' } };
  }
  return { ok: true };
}

/** Source_type dérivée d'une preuve (§8.4-11). */
export function proofSourceType(
  kind: 'session_trace' | 'command_output' | 'file' | 'diff' | 'url',
): 'observed_runtime' | 'code_config' | undefined {
  if (kind === 'session_trace' || kind === 'command_output') return 'observed_runtime';
  if (kind === 'file' || kind === 'diff') return 'code_config';
  return undefined;
}
