/**
 * Machine-checkable contract inventory for Mission Hub.
 * Keep in sync with schema enums, auth scopes, REST routes, MCP tools,
 * MCP descriptions, and docs/AGENT_USAGE.md.
 */

export const AGENT_USAGE_CONTRACT = {
  version: 'v3.5',
  path: 'docs/AGENT_USAGE.md',
} as const;

export const CONTRACT_ENUMS = {
  mission_status: [
    'backlog',
    'todo',
    'in_progress',
    'review',
    'done',
    'blocked',
  ],
  run_status: ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED'],
  run_purpose: [
    'research',
    'implementation',
    'runtime_verification',
    'independent_review',
    'incident_analysis',
    'maintenance',
    'migration',
    'benchmark',
    'other',
    'architecture',
    'planning',
    'jev_gate',
  ],
  // STALE est une projection de mission uniquement : jamais écrit sur un run.
  review_state: ['NONE', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'STALE'],
  summary_type: [
    'agent_self_report',
    'reviewer_validated',
    'operator_note',
    'research_report',
    'plan_summary',
    'plan_approval',
    'jev_decision',
    'review_report',
  ],
  review_attempt_state: [
    'CLAIMED',
    'SESSION_RECORDED',
    'PROMPT_SENT',
    'VERDICT_RECORDED',
    'TECH_ERROR',
    'TIMED_OUT',
    'SUPERSEDED',
  ],
  source_kind: ['doc', 'link'],
  session_status: ['OPEN', 'CLOSED', 'ABORTED'],
  claim_release_reason: ['completed', 'failed', 'abandoned', 'expired'],
  mission_stage: ['research', 'architecture', 'plan', 'execution', 'done'],
} as const;

export const CONTRACT_SCOPES = [
  'missions:read',
  'missions:write',
  'runs:read',
  'runs:write',
  'summaries:read',
  'summaries:write',
  'evidence:read',
  'evidence:write',
  'clients:admin',
  'verify:admin',
  'approvals:human',
] as const;

export const CONTRACT_TABLES = [
  'missions',
  'mission_checklist_items',
  'mission_sources',
  'mission_events',
  'agent_sessions',
  'execution_runs',
  'execution_events',
  'summaries',
  'evidence',
  'api_clients',
  'mission_claims',
  'claim_delegations',
  'schema_migrations',
  'review_attempts',
  'review_budget_days',
] as const;

/** Mapping d'entrée de review-outcome (constante documentaire, pas un type DB). */
export const CONTRACT_DOCUMENTARY_ENUMS = {
  review_outcome: ['tech_error', 'timeout', 'superseded'],
} as const;

/** Colonnes ajoutées par la v3.5 (vérifiées par le test de dérive). */
export const CONTRACT_COLUMNS = [
  'execution_runs.revision',
  'review_attempts.reasoning_tokens',
] as const;

export const CONTRACT_REST_ROUTES = [
  'GET /health',
  'GET /ready',
  'GET /api/v1/admin/clients',
  'POST /api/v1/admin/clients',
  'POST /api/v1/admin/clients/:clientId/revoke',
  'DELETE /api/v1/admin/verify-fixtures/:missionId',
  'GET /api/v1/missions',
  'GET /api/v1/missions/:id',
  'POST /api/v1/missions',
  'PATCH /api/v1/missions/:id',
  'GET /api/v1/missions/:id/checklist',
  'POST /api/v1/missions/:id/checklist',
  'PATCH /api/v1/missions/:id/checklist/:itemId',
  'DELETE /api/v1/missions/:id/checklist/:itemId',
  'GET /api/v1/missions/:id/sources',
  'POST /api/v1/missions/:id/sources',
  'DELETE /api/v1/missions/:id/sources/:sourceId',
  'GET /api/v1/missions/:id/events',
  'GET /api/v1/missions/:id/claim',
  'POST /api/v1/missions/:id/claim',
  'POST /api/v1/claims/:claimId/renew',
  'POST /api/v1/claims/:claimId/release',
  'GET /api/v1/missions/:id/runs',
  'GET /api/v1/missions/:id/research-reports',
  'GET /api/v1/missions/:id/research-report',
  'GET /api/v1/missions/:id/jev-evaluations',
  'POST /api/v1/missions/:id/plan-approval',
  'GET /api/v1/jev-gate',
  'POST /api/v1/runs',
  'PATCH /api/v1/runs/:id/status',
  'GET /api/v1/runs/:id/events',
  'POST /api/v1/runs/:id/summaries',
  'GET /api/v1/runs/:id/summaries',
  'POST /api/v1/runs/:id/evidence',
  'GET /api/v1/runs/:id/evidence',
  'POST /api/v1/missions/:id/review-report',
  'GET /api/v1/review-reports/:id',
  'POST /api/v1/missions/:id/review-session',
  'GET /api/v1/review-sessions',
  'POST /api/v1/claims/:claimId/review-outcome',
  'GET /api/v1/review-budget',
  'ALL /mcp',
] as const;

export const CONTRACT_MCP_TOOLS = [
  'missions.list',
  'missions.get',
  'missions.create',
  'missions.update',
  'missions.checklist.list',
  'missions.checklist.add',
  'missions.checklist.update',
  'missions.checklist.remove',
  'missions.sources.list',
  'missions.sources.add',
  'missions.sources.remove',
  'missions.events.list',
  'missions.claim.get',
  'missions.claim',
  'missions.claim.renew',
  'missions.claim.release',
  'runs.list',
  'runs.create',
  'runs.updateStatus',
  'research.listReports',
  'research.getCanonicalReport',
  'runs.listEvents',
  'runs.recordSummary',
  'runs.listSummaries',
  'runs.recordEvidence',
  'runs.listEvidence',
  'jev.listEvaluations',
  'jev.getGateStatus',
  'missions.planApproval',
  'clients.list',
  'clients.create',
  'clients.revoke',
  'missions.reviewSession',
  'missions.reviewOutcome',
  'missions.reviewReport',
  'reviews.listSessions',
  'reviews.getBudget',
  'reviews.get',
] as const;

/** Constantes de politique de revue (v3.5), vérifiées par le test de dérive. */
export const CONTRACT_CONSTANTS = {
  REVIEW_MAX_VERDICTS_PER_REVISION: 3,
  REVIEW_MAX_INCIDENTS_PER_REVISION: 3,
  REVIEW_BACKOFF_BASE_SECONDS: 300,
  REVIEW_BACKOFF_MAX_SECONDS: 3600,
  REVIEW_MAX_RESERVATION_USD: 0.6,
  DEFAULT_REVIEW_DAILY_BUDGET_USD: 5.0,
} as const;

/** MCP descriptions are lifecycle docs for models — keep aligned with AGENT_USAGE.md. */
export const CONTRACT_MCP_TOOL_DESCRIPTIONS = {
  'missions.list':
    'Discover durable missions, bounded and paginated: default limit 50, max 200, plus offset, status, stage, parentId and a text query. Each row carries body_excerpt (200 chars) and body_length, never the full body — read one mission with missions.get. Prefer list/get before creating duplicates. Business status is not a lock — use claims for exclusive work. See docs/AGENT_USAGE.md v3.5.',
  'missions.get':
    'Get one durable mission by id, including the review projection (review_state NONE|PENDING_APPROVAL|APPROVED|REJECTED|STALE, review_is_current, review_report_id, review_completed_at, reviewed_run_id, reviewed_revision, current_author_run_id, current_revision, review_attempts counters). A stale APPROVED is never shown as APPROVED. Read checklist/sources/events next for context before claiming or updating.',
  'missions.create':
    'Create a durable mission (business state). Set status todo when actionable. Does not claim or create a run — call missions.claim when exclusive execution is required.',
  'missions.update':
    'Patch durable mission fields including business status (backlog…done/blocked) and lifecycle stage (research|architecture|plan|execution|done). Never use status as an execution lock; use missions.claim / renew / release.',
  'missions.checklist.list':
    'List ordered checklist gates for a mission (progress decomposition).',
  'missions.checklist.add':
    'Add an ordered checklist gate to a mission.',
  'missions.checklist.update':
    'Update a checklist item (text, done, position) owned by the mission.',
  'missions.checklist.remove':
    'Remove a checklist item owned by the mission.',
  'missions.sources.list':
    'List linked sources (docs/links) for a mission.',
  'missions.sources.add':
    'Attach a unique source path/URL (kind doc|link). Prefer sources over stuffing large docs into the body.',
  'missions.sources.remove':
    'Remove a source owned by the mission.',
  'missions.events.list':
    'List append-only mission audit events (includes claim.acquired/renewed/expired/released and expiry diagnosis).',
  'missions.claim.get':
    'Get the active non-expired claim for a mission, if any (with reviewSession for independent_review claims). Null means the mission is free to claim.',
  'missions.claim':
    'Atomically claim a mission with a lease and create the linked RUNNING execution run + session. One open claim per mission; conflict → claim_conflict. purpose=independent_review requires reviewBudget {reservedCostUsd <= maxReservationUsd} and enforces review guards (mission in review, completed author run, no report already recorded for that run, attempts not exhausted, no active backoff, daily budget reservation); the response adds reviewSession. Prefer this over runs.create when exclusive work is required. See docs/AGENT_USAGE.md v3.5.',
  'missions.claim.renew':
    'Renew/heartbeat an owned active claim lease. Fails if not owned, already released, or expired.',
  'missions.claim.release':
    'Release an owned claim. completed requires summary+evidence and terminalizes the run COMPLETED (a review claim also requires the attempt in VERDICT_RECORDED, else review_verdict_required); failed|abandoned terminalizes FAILED and closes an open review attempt as TECH_ERROR (lease_expired when the lease was already over, conservative 0.60 USD if no review-outcome was recorded). Couples claim and run in one transaction.',
  'runs.list':
    'List execution runs for a mission (newest first, with revision and reviewSession when the run is a review attempt), optionally filtered by typed purpose. Legacy runs may have purpose=null.',
  'runs.create':
    'Create a run without claiming, optionally with typed purpose (research|implementation|runtime_verification|independent_review|incident_analysis|maintenance|migration|benchmark|other|architecture|planning|jev_gate). Refuses a replayed externalRunId with run_exists (409 REST, toolError on MCP) naming the run that already holds it. Prefer missions.claim for exclusive work.',
  'runs.updateStatus':
    'Update run status (PENDING|RUNNING|COMPLETED|FAILED). Optional revision: the author declares the reviewed content hash (40 hex, 64 hex or sha256:+64 hex); once set a different value is refused with revision_immutable, an identical replay is a no-op. After claim expiry/reclaim, previous owners are fenced (claim_fenced). Prefer claim.release for terminalization on claimed work.',
  'research.listReports':
    'List all research_report summaries for research-purpose runs on a mission, newest first. The first item is canonical; older reports remain visible.',
  'research.getCanonicalReport':
    'Return the canonical research report for a mission: the newest research_report summary attached to a run with purpose=research, or null.',
  'runs.listEvents':
    'List execution events for a run (status changes, claim events, summaries, evidence).',
  'runs.recordSummary':
    'Append a typed summary (agent_self_report|research_report|operator_note|plan_summary|plan_approval|jev_decision) with optional provenance metadata. type=review_report and the legacy type=reviewer_validated are reserved: refused with summary_type_reserved — write review reports through missions.reviewReport. type=plan_approval additionally requires the approvals:human scope. Required before claim.release completed.',
  'runs.listSummaries':
    'List summaries for a run, optionally filtered by summary type.',
  'runs.recordEvidence':
    'Append evidence (kind, label, uri, metadata). When research taxonomy is supplied, source_type must be one of observed_runtime|real_data|code_config|internal_doc|external_primary|external_community|inference.',
  'runs.listEvidence':
    'List evidence references for a run.',
  'jev.listEvaluations':
    'List jev_decision summaries for a mission, newest first, optionally filtered by metadata.checkpoint. Record/read only — Jev gate enforcement is not implemented yet. See docs/AGENT_USAGE.md v3.5.',
  'jev.getGateStatus':
    'List recorded jev_decision summaries across all missions (unfiltered gate view). Record/read only — gate enforcement is not implemented yet.',
  'missions.planApproval':
    'Record a human plan approval (summary_type=plan_approval) for a mission. Requires the mint-forbidden approvals:human scope. Fails plan_not_open when the mission has no purpose=planning run, self_approval when the approver authored the plan_summary.',
  'clients.list':
    'List API clients (clientId, scopes, createdAt, revokedAt — never token hashes). Requires clients:admin; a scoped service client receives forbidden with required=["clients:admin"].',
  'clients.create':
    'Create an API client and return its plaintext token ONCE (never retrievable again — store it in a secret manager). Requires clients:admin. Rejects mint-forbidden scopes (clients:admin, verify:admin, approvals:human) with invalid_scopes and an existing clientId with client_exists.',
  'clients.revoke':
    'Revoke an API client by clientId (idempotent on the client row; its tokens stop authenticating). Requires clients:admin. Unknown clientId answers not_found.',
  'missions.reviewSession':
    'Independent review (v3.5): persist the OpenCode session (state SESSION_RECORDED) BEFORE sending the prompt, then mark PROMPT_SENT after the prompt was accepted. Scoped to the reviewer client active claim (runs:write); one attempt per claim; a session or prompt is never recorded twice with different values.',
  'missions.reviewOutcome':
    'Independent review (v3.5): close the attempt as an incident — tech_error | timeout | superseded — never a verdict. With budget: real tokens + pricing (reasoning included) + costUsd recomputed and validated (zero-token pre-prompt failure: costUsd 0 releases the 0.60 USD reservation); without budget the 0.60 USD reservation is spent conservatively. Then release the claim (failed for tech_error/timeout, abandoned for superseded).',
  'missions.reviewReport':
    'Independent review (v3.5): the ONLY write door for a review report (summaries:write). Requires an open claim owned by the caller on a mission in review, a run purpose=independent_review, an attempt in PROMPT_SENT with the same session, freshness (reviewedRunId = current author run, reviewedRevision = current revision), a foreign terminal reviewed run, one report per reviewed run (review_already_recorded even when the existing report is STALE), a completed structured scope with at least one proof, approvedScope for APPROVED, and a token budget whose costUsd is recomputed. Never changes missions.status; never corrects anything.',
  'reviews.listSessions':
    'Independent review (v3.5): list review sessions (review_attempts with state, session, promptSha256, promptKey, budget, verdict, leaseExpired). active=true (default) returns open attempts for crash recovery; pendingRelease=true returns finished attempts whose claim is still open. runs:read.',
  'reviews.getBudget':
    'Independent review (v3.5): read the review budget day (Europe/Paris) — day, capUsd, maxReservationUsd, reservedUsd, spentUsd, remainingUsd, updatedAt. The 80 percent alert and the insufficient-balance policy are dispatcher-side; the server emits no alert and no event. runs:read.',
  'reviews.get':
    'Independent review (v3.5): read one review report with its content and recomputed freshness — isCurrent, currentAuthorRunId, currentRevision, supersededBy. A report approved then staled reads back isCurrent=false with its original verdict; never treat a stale APPROVED as valid. summaries:read.',
} as const satisfies Record<(typeof CONTRACT_MCP_TOOLS)[number], string>;

export interface ContractInventory {
  agentUsage: typeof AGENT_USAGE_CONTRACT;
  constants: typeof CONTRACT_CONSTANTS;
  documentaryEnums: typeof CONTRACT_DOCUMENTARY_ENUMS;
  enums: typeof CONTRACT_ENUMS;
  scopes: typeof CONTRACT_SCOPES;
  tables: typeof CONTRACT_TABLES;
  restRoutes: typeof CONTRACT_REST_ROUTES;
  mcpTools: typeof CONTRACT_MCP_TOOLS;
  mcpToolDescriptions: typeof CONTRACT_MCP_TOOL_DESCRIPTIONS;
}

export function buildContractInventory(): ContractInventory {
  return {
    agentUsage: AGENT_USAGE_CONTRACT,
    constants: CONTRACT_CONSTANTS,
    documentaryEnums: CONTRACT_DOCUMENTARY_ENUMS,
    enums: CONTRACT_ENUMS,
    scopes: CONTRACT_SCOPES,
    tables: CONTRACT_TABLES,
    restRoutes: CONTRACT_REST_ROUTES,
    mcpTools: CONTRACT_MCP_TOOLS,
    mcpToolDescriptions: CONTRACT_MCP_TOOL_DESCRIPTIONS,
  };
}
