import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import type { ClientCredential, Scope } from '../src/auth/config.js';
import { MissionHubStore } from '../src/db/store.js';
import { escalationReasonFor } from '../src/db/review-store.js';
import { reviewBackoffSeconds, computeReviewCost, validateActualBudget } from '../src/review.js';

const databaseUrl = process.env.DATABASE_URL;

const AUTHOR_SCOPES: Scope[] = [
  'missions:read',
  'missions:write',
  'runs:read',
  'runs:write',
  'summaries:read',
  'summaries:write',
  'evidence:read',
  'evidence:write',
];
const REVIEWER_SCOPES: Scope[] = [
  'missions:read',
  'runs:read',
  'runs:write',
  'summaries:read',
  'summaries:write',
  'evidence:read',
];
const READER_SCOPES: Scope[] = ['missions:read', 'runs:read', 'summaries:read'];

const credentials: ClientCredential[] = [
  { clientId: 'author-client', token: 'author-token', scopes: new Set(AUTHOR_SCOPES) },
  { clientId: 'reviewer-client', token: 'reviewer-token', scopes: new Set(REVIEWER_SCOPES) },
  { clientId: 'other-client', token: 'other-token', scopes: new Set(REVIEWER_SCOPES) },
  { clientId: 'reader-client', token: 'reader-token', scopes: new Set(READER_SCOPES) },
  { clientId: 'missions-reader', token: 'missions-reader-token', scopes: new Set(['missions:read'] as Scope[]) },
];

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const PROMPT_SHA = 'c'.repeat(64);
const PROOF_SHA = 'd'.repeat(64);
const SESSION = 'ses_review_test_1';

type Json = Record<string, unknown>;

function proofs() {
  return [
    { id: 'P1', kind: 'session_trace', label: 'Trace de session', uri: 'missionhub://session/1', sha256: PROOF_SHA },
    { id: 'P2', kind: 'command_output', label: 'Sortie des tests', uri: 'missionhub://output/1', sha256: PROOF_SHA },
  ];
}

function budget(overrides: Json = {}) {
  return {
    inputTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 200,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    costUsd: 0.002125,
    costSource: 'calculated_from_tokens',
    pricing: {
      source: 'omniroute',
      retrievedAt: '2026-12-27T00:00:00.000Z',
      model: 'test-model',
      ratesPerMillion: { input: 1, output: 2, reasoning: 0.5, cacheRead: 0.25, cacheWrite: 0 },
    },
    ...overrides,
  };
}

function scopePass() {
  return {
    codeConformity: { result: 'pass', summary: 'Conforme', proofIds: ['P1'] },
    tests: { result: 'pass', summary: 'Tests verts', proofIds: ['P2'] },
    runtime: { result: 'not_verified', summary: 'Non exécuté', proofIds: [] },
    acceptanceCriteria: { result: 'pass', summary: 'Critères couverts', proofIds: ['P1'] },
    excluded: [],
  };
}

function approvedScope(overrides: Json = {}) {
  return {
    areas: ['codeConformity', 'tests', 'acceptanceCriteria'],
    statements: ['Conforme au périmètre approuvé'],
    excluded: ['runtime non vérifié'],
    excludedAreas: ['runtime'],
    ...overrides,
  };
}

function reportBody(overrides: Json = {}) {
  return {
    verdict: 'APPROVED',
    session: SESSION,
    content: 'Rapport de revue indépendante',
    findings: [],
    proofs: proofs(),
    scope: scopePass(),
    approvedScope: approvedScope(),
    budget: budget(),
    ...overrides,
  };
}

describe.skipIf(!databaseUrl)('review_report v3.5 contract', () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const store = new MissionHubStore(pool);
  const app = createApp(store, { envCredentials: credentials });
  let seq = 0;

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE review_attempts, review_budget_days, evidence, summaries, execution_events,
        mission_claims, execution_runs, agent_sessions, mission_events, mission_sources,
        mission_checklist_items, missions, api_clients RESTART IDENTITY CASCADE`,
    );
  });

  afterEach(async () => {
    delete process.env.MISSION_HUB_REVIEW_DAILY_BUDGET_USD;
    delete process.env.MISSION_HUB_REVIEW_MAX_RESERVATION_USD;
  });

  afterAll(async () => {
    await pool.end();
  });

  async function request(method: string, path: string, token: string, body?: Json) {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: {
        Host: 'localhost',
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: Json = {};
    try {
      parsed = JSON.parse(text) as Json;
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed };
  }

  async function mkMission(status = 'review'): Promise<number> {
    const r = await request('POST', '/api/v1/missions', 'author-token', {
      title: `Revue test ${++seq}`,
      status,
    });
    expect(r.status).toBe(201);
    return (r.body.mission as { id: number }).id;
  }

  async function mkAuthorRun(
    missionId: number,
    opts: { completed?: boolean; revision?: string; token?: string } = {},
  ): Promise<number> {
    const n = ++seq;
    const r = await request('POST', '/api/v1/runs', opts.token ?? 'author-token', {
      missionId,
      runtime: 'opencode',
      agent: 'author',
      externalSessionId: `author-session-${n}`,
      externalRunId: `author-run-${n}`,
      purpose: 'implementation',
    });
    expect(r.status).toBe(201);
    const runId = (r.body.run as { id: number }).id;
    if (opts.completed !== false) {
      const patch = await request(
        'PATCH',
        `/api/v1/runs/${runId}/status`,
        opts.token ?? 'author-token',
        { status: 'COMPLETED', ...(opts.revision ? { revision: opts.revision } : {}) },
      );
      expect(patch.status).toBe(200);
    }
    return runId;
  }

  async function claimReview(missionId: number, opts: { token?: string; extra?: Json } = {}) {
    const n = ++seq;
    return request('POST', `/api/v1/missions/${missionId}/claim`, opts.token ?? 'reviewer-token', {
      runtime: 'opencode',
      agent: 'reviewer',
      externalSessionId: `rev-session-${n}`,
      externalRunId: `rev-run-${n}`,
      purpose: 'independent_review',
      reviewBudget: { reservedCostUsd: 0.6 },
      ...(opts.extra ?? {}),
    });
  }

  async function recSession(
    missionId: number,
    state: 'SESSION_RECORDED' | 'PROMPT_SENT',
    opts: { token?: string; session?: string; promptSha256?: string } = {},
  ) {
    return request('POST', `/api/v1/missions/${missionId}/review-session`, opts.token ?? 'reviewer-token', {
      session: opts.session ?? SESSION,
      state,
      promptSha256: opts.promptSha256 ?? PROMPT_SHA,
    });
  }

  /** Mission en review + run auteur complété + claim + session + prompt envoyé. */
  async function activeReview(opts: { revision?: string; authorToken?: string } = {}) {
    const missionId = await mkMission();
    const authorRunId = await mkAuthorRun(missionId, {
      revision: opts.revision,
      token: opts.authorToken,
    });
    const claim = await claimReview(missionId);
    expect(claim.status).toBe(201);
    const claimBody = claim.body as {
      claim: { id: number };
      run: { id: number };
      reviewSession: { attemptId: number; promptKey: string };
    };
    expect((await recSession(missionId, 'SESSION_RECORDED')).status).toBe(200);
    expect((await recSession(missionId, 'PROMPT_SENT')).status).toBe(200);
    return {
      missionId,
      authorRunId,
      claimId: claimBody.claim.id,
      runId: claimBody.run.id,
      attemptId: claimBody.reviewSession.attemptId,
      promptKey: claimBody.reviewSession.promptKey,
      revision: opts.revision ?? `run:${authorRunId}`,
    };
  }

  async function budgetRow(day?: string) {
    const res = await pool.query<{ day: string; cap_usd: string; reserved_usd: string; spent_usd: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, cap_usd::text, reserved_usd::text, spent_usd::text
       FROM review_budget_days
       WHERE ($1::text IS NULL OR day = $1::date)
       ORDER BY day DESC LIMIT 1`,
      [day ?? null],
    );
    return res.rows[0] ?? null;
  }

  async function backdateIncident(missionId: number) {
    await pool.query(
      `UPDATE review_attempts
       SET finished_at = now() - interval '1 hour',
           claim_id = claim_id
       WHERE mission_id = $1 AND finished_at IS NOT NULL`,
      [missionId],
    );
    await pool.query(
      `UPDATE review_attempts SET finished_at = now() - interval '1 hour' WHERE mission_id = $1`,
      [missionId],
    );
  }

  // -------------------------------------------------------------------------
  // A & B — surface, fraîcheur
  // -------------------------------------------------------------------------

  it('3. contract v3.5 constants and schema shapes', async () => {
    const { CONTRACT_CONSTANTS, CONTRACT_COLUMNS, CONTRACT_TABLES } = await import(
      '../src/contract/inventory.js'
    );
    expect(CONTRACT_CONSTANTS.REVIEW_MAX_VERDICTS_PER_REVISION).toBe(3);
    expect(CONTRACT_CONSTANTS.REVIEW_MAX_INCIDENTS_PER_REVISION).toBe(3);
    expect(CONTRACT_CONSTANTS.REVIEW_BACKOFF_BASE_SECONDS).toBe(300);
    expect(CONTRACT_CONSTANTS.REVIEW_BACKOFF_MAX_SECONDS).toBe(3600);
    expect(CONTRACT_CONSTANTS.REVIEW_MAX_RESERVATION_USD).toBe(0.6);
    expect(CONTRACT_CONSTANTS.DEFAULT_REVIEW_DAILY_BUDGET_USD).toBe(5);
    expect(CONTRACT_TABLES).toContain('review_attempts');
    expect(CONTRACT_TABLES).toContain('review_budget_days');
    expect(CONTRACT_COLUMNS).toContain('execution_runs.revision');
    expect(CONTRACT_COLUMNS).toContain('review_attempts.reasoning_tokens');
  });

  it('4. mission in review without author run: projection stays NONE', async () => {
    const missionId = await mkMission();
    const r = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    expect(r.status).toBe(200);
    const m = r.body.mission as Json;
    expect(m.review_state).toBe('NONE');
    expect(m.review_is_current).toBe(false);
    expect(m.review_report_id).toBeNull();
    expect(m.reviewed_run_id).toBeNull();
  });

  it('5. claim independent_review requires author run and budget', async () => {
    const missionId = await mkMission();
    const noAuthor = await claimReview(missionId);
    expect(noAuthor.status).toBe(409);
    expect(noAuthor.body.error).toBe('no_author_run');

    const runId = await mkAuthorRun(missionId, { completed: false });
    const running = await claimReview(missionId);
    expect(running.status).toBe(409);
    expect(running.body.error).toBe('reviewed_run_not_completed');
    expect(running.body.reviewedRunId).toBe(runId);

    const missing = await claimReview(missionId, { extra: { reviewBudget: undefined } });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('invalid_request');
  });

  it('6. revision declared by the owner then replayed idempotently', async () => {
    const missionId = await mkMission();
    const runId = await mkAuthorRun(missionId, { completed: false });
    const first = await request('PATCH', `/api/v1/runs/${runId}/status`, 'author-token', {
      status: 'RUNNING',
      revision: HASH_A,
    });
    expect(first.status).toBe(200);
    expect((first.body.run as Json).revision).toBe(HASH_A);
    const replay = await request('PATCH', `/api/v1/runs/${runId}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: HASH_A,
    });
    expect(replay.status).toBe(200);
    const listed = await request('GET', `/api/v1/missions/${missionId}/runs`, 'reader-token');
    const runs = listed.body.runs as Json[];
    expect(runs[0].revision).toBe(HASH_A);
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    expect((m.body.mission as Json).current_revision).toBe(HASH_A);
  });

  it('7. APPROVED report projects APPROVED/isCurrent and is returned by reviews.get', async () => {
    const { missionId, authorRunId, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const rr = rep.body.reviewReport as Json;
    expect(rr.verdict).toBe('APPROVED');
    expect(rr.reviewState).toBe('APPROVED');

    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('APPROVED');
    expect(mission.review_is_current).toBe(true);
    expect(mission.review_report_id).toBe(rr.reportId);
    expect(mission.review_completed_at).toBeTruthy();
    expect(mission.reviewed_run_id).toBe(authorRunId);
    expect(mission.reviewed_revision).toBe(revision);

    const got = await request('GET', `/api/v1/review-reports/${rr.reportId}`, 'reader-token');
    expect(got.status).toBe(200);
    const report = got.body.reviewReport as Json;
    expect(report.isCurrent).toBe(true);
    expect(report.supersededBy).toBeNull();
    expect(report.currentAuthorRunId).toBe(authorRunId);
    expect(report.currentRevision).toBe(revision);
    expect(report.verdict).toBe('APPROVED');
  });

  it('8-9. a new author run or a late revision marks the report STALE without losing it', async () => {
    const { missionId, authorRunId, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const reportId = (rep.body.reviewReport as Json).reportId;

    const a2 = await mkAuthorRun(missionId, { completed: false });
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('STALE');
    expect(mission.review_is_current).toBe(false);
    expect(mission.current_author_run_id).toBe(a2);
    expect(mission.review_report_id).toBe(reportId);
    expect(mission.reviewed_run_id).toBe(authorRunId);
    expect(mission.reviewed_revision).toBe(revision);
    expect(JSON.stringify(mission)).not.toMatch(/"review_state":"APPROVED"/);

    const got = await request('GET', `/api/v1/review-reports/${reportId}`, 'reader-token');
    const report = got.body.reviewReport as Json;
    expect(report.isCurrent).toBe(false);
    expect(report.verdict).toBe('APPROVED');
    expect(report.supersededBy).toEqual({ authorRunId: a2, revision: `run:${a2}` });

    const listed = await request('GET', `/api/v1/missions?limit=50`, 'reader-token');
    const items = listed.body.missions as Json[];
    const row = items.find((x) => x.id === missionId) as Json;
    expect(row.review_state).toBe('STALE');
    expect(row.review_is_current).toBe(false);
  });

  it('9b. report under run:<id> then late revision declaration makes the mission STALE', async () => {
    const { missionId, authorRunId, claimId: claimId9b, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const rel9b = await request('POST', `/api/v1/claims/${claimId9b}/release`, 'reviewer-token', { reason: 'completed' });
    expect(rel9b.status).toBe(200);
    const patch = await request('PATCH', `/api/v1/runs/${authorRunId}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: HASH_A,
    });
    expect(patch.status).toBe(200);
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('STALE');
    expect(mission.review_is_current).toBe(false);
    expect(mission.current_revision).toBe(HASH_A);
    expect(mission.reviewed_revision).toBe(`run:${authorRunId}`);
  });

  it('9c. report with a wrong revision is refused reviewed_revision_mismatch', async () => {
    const { missionId, authorRunId } = await activeReview({ revision: HASH_A });
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: HASH_B,
    });
    expect(rep.status).toBe(409);
    expect(rep.body.error).toBe('reviewed_revision_mismatch');
    expect(rep.body.reviewedRevision).toBe(HASH_B);
    expect(rep.body.currentRevision).toBe(HASH_A);
    const count = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM summaries WHERE type = 'review_report'`);
    expect(count.rows[0].n).toBe('0');
  });

  it('10. revision is immutable and format-checked', async () => {
    const missionId = await mkMission();
    const runId = await mkAuthorRun(missionId, { revision: HASH_A });
    const change = await request('PATCH', `/api/v1/runs/${runId}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: HASH_B,
    });
    expect(change.status).toBe(409);
    expect(change.body.error).toBe('revision_immutable');
    expect(change.body.runId).toBe(runId);
    expect(change.body.currentRevision).toBe(HASH_A);

    const mission2 = await mkMission();
    const run2 = await mkAuthorRun(mission2);
    const bad = await request('PATCH', `/api/v1/runs/${run2}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: 'not-a-hash',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_request');
  });

  it('11. freshness guards at claim and at write', async () => {
    const missionId = await mkMission();
    const a1 = await mkAuthorRun(missionId);
    const claim = await claimReview(missionId);
    expect(claim.status).toBe(201);
    expect((await recSession(missionId, 'SESSION_RECORDED')).status).toBe(200);
    expect((await recSession(missionId, 'PROMPT_SENT')).status).toBe(200);

    // A2 appears while the reviewer works
    const a2 = await mkAuthorRun(missionId, { completed: false });
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: a1,
      reviewedRevision: `run:${a1}`,
    });
    expect(rep.status).toBe(409);
    expect(rep.body.error).toBe('reviewed_run_superseded');
    expect(rep.body.currentAuthorRunId).toBe(a2);

    // claim on a mission not in review
    const doneMission = await mkMission('done');
    await mkAuthorRun(doneMission);
    const notReview = await claimReview(doneMission);
    expect(notReview.status).toBe(409);
    expect(notReview.body.error).toBe('mission_not_in_review');
    expect(notReview.body.status).toBe('done');
  });

  it('11b. claim on a FAILED author run is refused', async () => {
    const missionId = await mkMission();
    const runId = await mkAuthorRun(missionId, { completed: false });
    const patched = await request('PATCH', `/api/v1/runs/${runId}/status`, 'author-token', {
      status: 'FAILED',
    });
    expect(patched.status).toBe(200);
    const claim = await claimReview(missionId);
    expect(claim.status).toBe(409);
    expect(claim.body.error).toBe('reviewed_run_not_completed');
    expect(claim.body.status).toBe('FAILED');
  });

  it('12. a new author run allows a new review and a second report on the same run is refused', async () => {
    const { missionId, authorRunId, claimId, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody({ verdict: 'NEEDS_HUMAN', approvedScope: undefined }),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const reportId = (rep.body.reviewReport as Json).reportId;
    const rel = await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', {
      reason: 'completed',
    });
    expect(rel.status).toBe(200);

    const again = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody({ verdict: 'NEEDS_HUMAN', approvedScope: undefined }),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(again.status).toBe(409);

    const a2 = await mkAuthorRun(missionId, { revision: HASH_B });
    const claim2 = await claimReview(missionId);
    expect(claim2.status).toBe(201);
    expect((await recSession(missionId, 'SESSION_RECORDED')).status).toBe(200);
    expect((await recSession(missionId, 'PROMPT_SENT')).status).toBe(200);
    const rep2 = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: a2,
      reviewedRevision: HASH_B,
    });
    expect(rep2.status).toBe(201);
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('APPROVED');
    expect(mission.review_is_current).toBe(true);
    expect(mission.reviewed_run_id).toBe(a2);
    const old = await request('GET', `/api/v1/review-reports/${reportId}`, 'reader-token');
    expect((old.body.reviewReport as Json).isCurrent).toBe(false);
    const dup = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: a2,
      reviewedRevision: HASH_B,
    });
    expect(dup.status).toBe(409);
    expect(['review_already_recorded', 'claim_required']).toContain(dup.body.error);
  });

  it('13a. late revision on the reviewed run blocks the claim with review_already_recorded', async () => {
    const { missionId, authorRunId, claimId, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const reportId = (rep.body.reviewReport as Json).reportId;
    expect(
      (await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'completed' })).status,
    ).toBe(200);
    const patch = await request('PATCH', `/api/v1/runs/${authorRunId}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: HASH_A,
    });
    expect(patch.status).toBe(200);
    const before = await budgetRow();
    const openedBefore = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM review_attempts WHERE mission_id = $1`,
      [missionId],
    );
    const blocked = await claimReview(missionId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('review_already_recorded');
    expect(blocked.body.reviewedRunId).toBe(authorRunId);
    expect(blocked.body.reviewReportId).toBe(reportId);
    const openedAfter = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM review_attempts WHERE mission_id = $1`,
      [missionId],
    );
    expect(openedAfter.rows[0].n).toBe(openedBefore.rows[0].n);
    const after = await budgetRow();
    expect(after?.reserved_usd).toBe(before?.reserved_usd);
    const events = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM mission_events WHERE mission_id = $1 AND kind = 'review.attempt_opened'`,
      [missionId],
    );
    expect(Number(events.rows[0].n)).toBe(1);
    const got = await request('GET', `/api/v1/review-reports/${reportId}`, 'reader-token');
    expect(got.status).toBe(200);
    expect((got.body.reviewReport as Json).isCurrent).toBe(false);

    const a2 = await mkAuthorRun(missionId, { completed: true });
    const claim2 = await claimReview(missionId);
    expect(claim2.status).toBe(201);
    expect((claim2.body.run as Json).id).not.toBeUndefined();
    expect(a2).toBeGreaterThan(authorRunId);
  });

  // -------------------------------------------------------------------------
  // C — session persistée, reprise, anti-doublon
  // -------------------------------------------------------------------------

  it('14. claim independent_review returns reviewSession and emits events', async () => {
    const missionId = await mkMission();
    const authorRunId = await mkAuthorRun(missionId);
    const claim = await claimReview(missionId);
    expect(claim.status).toBe(201);
    const body = claim.body as {
      claim: { id: number };
      run: { id: number; status: string; purpose: string };
      reviewSession: Json;
      expiredPreviousClaimId: number | null;
    };
    expect(body.run.status).toBe('RUNNING');
    expect(body.run.purpose).toBe('independent_review');
    expect(body.reviewSession.state).toBe('CLAIMED');
    expect(body.reviewSession.session).toBeNull();
    expect(body.reviewSession.promptSha256).toBeNull();
    expect(body.reviewSession.promptKey).toBe(`mhrv-m${missionId}-c${body.claim.id}`);
    expect(body.reviewSession.authorRunId).toBe(authorRunId);
    expect(body.expiredPreviousClaimId).toBeNull();

    const active = await request('GET', `/api/v1/missions/${missionId}/claim`, 'reader-token');
    const activeClaim = active.body.claim as { reviewSession: Json };
    expect(activeClaim.reviewSession.state).toBe('CLAIMED');
    const runs = await request('GET', `/api/v1/missions/${missionId}/runs?purpose=independent_review`, 'reader-token');
    const reviewerRun = (runs.body.runs as { id: number; reviewSession: Json }[])[0];
    expect(reviewerRun.reviewSession.state).toBe('CLAIMED');

    const events = await pool.query<{ kind: string; payload: Json }>(
      `SELECT kind, payload FROM mission_events WHERE mission_id = $1 ORDER BY id`,
      [missionId],
    );
    const opened = events.rows.find((e) => e.kind === 'review.attempt_opened');
    expect(opened?.payload.promptKey).toBe(body.reviewSession.promptKey);
    expect(opened?.payload.reservedCostUsd).toBe(0.6);
    expect(opened?.payload.budgetDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const acquired = events.rows.find((e) => e.kind === 'claim.acquired');
    expect(acquired?.payload.reviewAttemptId).toBe(body.reviewSession.attemptId);
    expect(acquired?.payload.reservedCostUsd).toBe(0.6);
    const runEvents = await pool.query<{ kind: string }>(
      `SELECT kind FROM execution_events WHERE run_id = $1`,
      [body.run.id],
    );
    const kinds = runEvents.rows.map((r) => r.kind);
    expect(kinds).toContain('review.attempt_opened');
    expect(kinds).toContain('claim.acquired');
  });

  it('15. review-session transitions are persisted and idempotent', async () => {
    const missionId = await mkMission();
    await mkAuthorRun(missionId);
    const claimRes = await claimReview(missionId);
    expect(claimRes.status).toBe(201);
    const claimId15 = (claimRes.body.claim as { id: number }).id;

    const early = await recSession(missionId, 'PROMPT_SENT');
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('review_attempt_state');
    expect(early.body.state).toBe('CLAIMED');
    expect(early.body.missing).toEqual(['session']);

    const recorded = await recSession(missionId, 'SESSION_RECORDED');
    expect(recorded.status).toBe(200);
    const s1 = recorded.body.reviewSession as Json;
    expect(s1.session).toBe(SESSION);
    expect(s1.promptSha256).toBe(PROMPT_SHA);
    expect(s1.sessionRecordedAt).toBeTruthy();
    expect(s1.state).toBe('SESSION_RECORDED');

    const replay = await recSession(missionId, 'SESSION_RECORDED');
    expect(replay.status).toBe(200);
    expect((replay.body.reviewSession as Json).state).toBe('SESSION_RECORDED');

    const conflict = await recSession(missionId, 'SESSION_RECORDED', { session: 'other-session' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe('review_session_conflict');
    expect(conflict.body.recordedSession).toBe(SESSION);

    const prompt = await recSession(missionId, 'PROMPT_SENT');
    expect(prompt.status).toBe(200);
    const s2 = prompt.body.reviewSession as Json;
    expect(s2.state).toBe('PROMPT_SENT');
    expect(s2.promptSentAt).toBeTruthy();
    expect((await recSession(missionId, 'PROMPT_SENT')).status).toBe(200);

    const back = await recSession(missionId, 'SESSION_RECORDED');
    expect(back.status).toBe(409);
    expect(back.body.error).toBe('review_attempt_state');

    const bad = await request('POST', `/api/v1/missions/${missionId}/review-session`, 'reviewer-token', {
      session: SESSION,
      state: 'PROMPT_SENT',
      promptSha256: 'zz',
    });
    expect(bad.status).toBe(400);
    const unknown = await request('POST', `/api/v1/missions/${missionId}/review-session`, 'reviewer-token', {
      session: SESSION,
      state: 'PROMPT_SENT',
      promptSha256: PROMPT_SHA,
      extra: true,
    });
    expect(unknown.status).toBe(400);

    // Terminal attempt refuses further transitions
    const outcomeRes = await request('POST', `/api/v1/claims/${claimId15}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'opencode_unreachable',
    });
    expect(outcomeRes.status).toBe(200);
    const closed = await recSession(missionId, 'PROMPT_SENT');
    expect(closed.status).toBe(409);
    expect(closed.body.error).toBe('review_attempt_closed');
    expect(closed.body.state).toBe('TECH_ERROR');
  });

  it('16. review-session guards: ownership, claim, expiry, purpose, missing attempt, scope', async () => {
    const missionId = await mkMission();
    await mkAuthorRun(missionId);
    const unclaimed = await recSession(missionId, 'SESSION_RECORDED');
    expect(unclaimed.status).toBe(409);
    expect(unclaimed.body.error).toBe('claim_required');

    expect((await claimReview(missionId)).status).toBe(201);
    const notOwner = await recSession(missionId, 'SESSION_RECORDED', { token: 'other-token' });
    expect(notOwner.status).toBe(403);
    expect(notOwner.body.error).toBe('claim_not_owned');
    const noScope = await recSession(missionId, 'SESSION_RECORDED', { token: 'reader-token' });
    expect(noScope.status).toBe(403);

    await pool.query(
      `UPDATE mission_claims SET claimed_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE mission_id = $1`,
      [missionId],
    );
    const expired = await recSession(missionId, 'SESSION_RECORDED');
    expect(expired.status).toBe(409);
    expect(expired.body.error).toBe('claim_expired');

    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const claim = await claimReview(m2);
    const claimRunId = (claim.body.run as { id: number }).id;
    await pool.query(`UPDATE execution_runs SET purpose = 'implementation' WHERE id = $1`, [claimRunId]);
    const notReviewRun = await recSession(m2, 'SESSION_RECORDED');
    expect(notReviewRun.status).toBe(409);
    expect(notReviewRun.body.error).toBe('review_run_required');
    expect(notReviewRun.body.runId).toBe(claimRunId);

    const m3 = await mkMission();
    await mkAuthorRun(m3);
    const claim3 = await claimReview(m3);
    const claim3Id = (claim3.body.claim as { id: number }).id;
    await pool.query('DELETE FROM review_attempts WHERE claim_id = $1', [claim3Id]);
    const missing = await recSession(m3, 'SESSION_RECORDED');
    expect(missing.status).toBe(409);
    expect(missing.body.error).toBe('review_attempt_missing');
  });

  it('17. report before PROMPT_SENT or with a wrong session writes nothing', async () => {
    const missionId = await mkMission();
    const authorRunId = await mkAuthorRun(missionId);
    expect((await claimReview(missionId)).status).toBe(201);
    const body = { ...reportBody(), reviewedRunId: authorRunId, reviewedRevision: `run:${authorRunId}` };

    const atClaimed = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', body);
    expect(atClaimed.status).toBe(409);
    expect(atClaimed.body.error).toBe('review_attempt_state');
    expect(atClaimed.body.state).toBe('CLAIMED');
    expect(atClaimed.body.expected).toBe('PROMPT_SENT');

    expect((await recSession(missionId, 'SESSION_RECORDED')).status).toBe(200);
    const atRecorded = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', body);
    expect(atRecorded.status).toBe(409);
    expect(atRecorded.body.error).toBe('review_attempt_state');
    expect(atRecorded.body.state).toBe('SESSION_RECORDED');

    expect((await recSession(missionId, 'PROMPT_SENT')).status).toBe(200);
    const wrongSession = await request(
      'POST',
      `/api/v1/missions/${missionId}/review-report`,
      'reviewer-token',
      { ...body, session: 'other-session' },
    );
    expect(wrongSession.status).toBe(409);
    expect(wrongSession.body.error).toBe('review_session_mismatch');
    expect(wrongSession.body.expectedSession).toBe(SESSION);

    const counts = await pool.query<{ s: string; e: string; ev: string }>(
      `SELECT (SELECT count(*)::text FROM summaries) AS s,
              (SELECT count(*)::text FROM evidence) AS e,
              (SELECT count(*)::text FROM mission_events WHERE kind = 'review.report_recorded') AS ev`,
    );
    expect(counts.rows[0]).toEqual({ s: '0', e: '0', ev: '0' });
    const b = await budgetRow();
    expect(Number(b?.spent_usd)).toBe(0);
    expect(Number(b?.reserved_usd)).toBe(0.6);
  });

  it('18. review-sessions listing: active, pendingRelease, filters, leaseExpired', async () => {
    const m1 = await activeReview();
    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const claim2 = await claimReview(m2);
    const attempt2 = (claim2.body.reviewSession as { attemptId: number }).attemptId;

    const active = await request('GET', '/api/v1/review-sessions?active=true', 'reader-token');
    expect(active.status).toBe(200);
    const sessions = active.body.reviewSessions as Json[];
    expect(sessions).toHaveLength(2);
    const a2row = sessions.find((s) => s.missionId === m2) as Json;
    expect(a2row.state).toBe('CLAIMED');
    expect(a2row.leaseExpired).toBe(false);
    expect(a2row.claimReleasedAt).toBeNull();
    expect(a2row.claimExpiresAt).toBeTruthy();

    await pool.query(`UPDATE mission_claims SET claimed_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE mission_id = $1`, [m2]);
    const withLease = await request('GET', `/api/v1/review-sessions?missionId=${m2}`, 'reader-token');
    expect((withLease.body.reviewSessions as Json[])[0].leaseExpired).toBe(true);

    const filtered = await request('GET', `/api/v1/review-sessions?active=true&state=PROMPT_SENT&missionId=${m1.missionId}`, 'reader-token');
    const f = filtered.body.reviewSessions as Json[];
    expect(f).toHaveLength(1);
    expect(f[0].attemptId).toBe(m1.attemptId);

    const promptSent = await request('GET', '/api/v1/review-sessions?state=PROMPT_SENT', 'reader-token');
    expect(promptSent.status).toBe(200);
    const badState = await request('GET', '/api/v1/review-sessions?state=BOGUS', 'reader-token');
    expect(badState.status).toBe(400);
    expect(badState.body).toEqual({ error: 'invalid_request' });

    const limited = await request('GET', '/api/v1/review-sessions?active=true&limit=1', 'reader-token');
    expect((limited.body.reviewSessions as Json[])).toHaveLength(1);
    expect(limited.body.hasMore).toBe(true);
    const page2 = await request('GET', '/api/v1/review-sessions?active=true&limit=1&offset=1', 'reader-token');
    expect((page2.body.reviewSessions as Json[])).toHaveLength(1);
    expect(page2.body.hasMore).toBe(false);

    // pendingRelease
    await request('POST', `/api/v1/claims/${m1.claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'opencode_unreachable',
    });
    const pending = await request('GET', '/api/v1/review-sessions?pendingRelease=true', 'reader-token');
    const p = pending.body.reviewSessions as Json[];
    expect(p.map((x) => x.attemptId)).toContain(m1.attemptId);
    expect(p.find((x) => x.attemptId === m1.attemptId)?.claimReleasedAt).toBeNull();

    const all = await request('GET', '/api/v1/review-sessions?active=false', 'reader-token');
    expect(all.body.reviewSessions as Json[]).toHaveLength(2);
    expect(attempt2).toBeGreaterThan(0);

    const forbidden = await request('GET', '/api/v1/review-sessions', 'missions-reader-token');
    expect(forbidden.status).toBe(403);
  });

  it('21. crash after report before release: pendingRelease, release completes, no second report', async () => {
    const { missionId, authorRunId, claimId, runId, revision } = await activeReview();
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const pending = await request('GET', '/api/v1/review-sessions?pendingRelease=true', 'reader-token');
    const rows = pending.body.reviewSessions as Json[];
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('VERDICT_RECORDED');
    expect(rows[0].claimReleasedAt).toBeNull();

    const rel = await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', {
      reason: 'completed',
    });
    expect(rel.status).toBe(200);
    const runs21 = await request('GET', `/api/v1/missions/${missionId}/runs`, 'reader-token');
    const runBody = (runs21.body.runs as Json[]).find((x) => x.id === runId) as Json;
    expect(runBody.status).toBe('COMPLETED');
    const after = await request('GET', `/api/v1/review-sessions?pendingRelease=true`, 'reader-token');
    expect(after.body.reviewSessions as Json[]).toHaveLength(0);

    const duplicate = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(duplicate.status).toBe(409);

    // completed release without a verdict is refused
    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const claim = await claimReview(m2);
    const claimId2 = (claim.body.claim as { id: number }).id;
    const noVerdict = await request('POST', `/api/v1/claims/${claimId2}/release`, 'reviewer-token', {
      reason: 'completed',
    });
    expect(noVerdict.status).toBe(409);
    expect(noVerdict.body.error).toBe('review_verdict_required');
    expect(noVerdict.body.attemptState).toBe('CLAIMED');
  });

  it('22. expired lease: outcome refused, release failed closes conservatively, reclaim closes old attempt', async () => {
    const { claimId, attemptId } = await activeReview();
    await pool.query(
      `UPDATE mission_claims SET claimed_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE id = $1`,
      [claimId],
    );
    const refused = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'late',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('claim_expired');

    const rel = await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', {
      reason: 'failed',
    });
    expect(rel.status).toBe(200);
    const att = await pool.query<{ state: string; outcome_code: string; cost_source: string; cost_usd: string }>(
      'SELECT state, outcome_code, cost_source, cost_usd::text FROM review_attempts WHERE id = $1',
      [attemptId],
    );
    expect(att.rows[0].state).toBe('TECH_ERROR');
    expect(att.rows[0].outcome_code).toBe('lease_expired');
    expect(att.rows[0].cost_source).toBe('reservation_conservative');
    expect(Number(att.rows[0].cost_usd)).toBe(0.6);

    // Variant: reclaim after expiry closes the old attempt then opens a new one
    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const claim = await claimReview(m2);
    const claimId2 = (claim.body.claim as { id: number }).id;
    const oldAttempt = (claim.body.reviewSession as { attemptId: number }).attemptId;
    await pool.query(
      `UPDATE mission_claims SET claimed_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE id = $1`,
      [claimId2],
    );
    const reclaim = await claimReview(m2);
    expect(reclaim.status).toBe(201);
    expect((reclaim.body as { expiredPreviousClaimId: number }).expiredPreviousClaimId).toBe(claimId2);
    const old = await pool.query<{ state: string; outcome_code: string; finished_at: Date | null }>(
      'SELECT state, outcome_code, finished_at FROM review_attempts WHERE id = $1',
      [oldAttempt],
    );
    expect(old.rows[0].state).toBe('TECH_ERROR');
    expect(old.rows[0].outcome_code).toBe('lease_expired');
    expect(old.rows[0].finished_at).not.toBeNull();
    const fresh = await pool.query<{ state: string }>(
      'SELECT state FROM review_attempts WHERE mission_id = $1 AND finished_at IS NULL',
      [m2],
    );
    expect(fresh.rows).toHaveLength(1);
    expect(fresh.rows[0].state).toBe('CLAIMED');
    const b = await budgetRow();
    // both leases settled conservatively (2 x 0.60 spent), new 0.60 reserved
    expect(Number(b?.spent_usd)).toBe(1.2);
    expect(Number(b?.reserved_usd)).toBe(0.6);
  });

  it('23. concurrent review claims: one wins, the other conflicts; duplicate externalRunId rolls back', async () => {
    const missionId = await mkMission();
    await mkAuthorRun(missionId);
    const [c1, c2] = await Promise.all([claimReview(missionId), claimReview(missionId)]);
    const statuses = [c1.status, c2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const conflict = c1.status === 409 ? c1 : c2;
    expect(conflict.body.error).toBe('claim_conflict');
    const attempts = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM review_attempts WHERE mission_id = $1',
      [missionId],
    );
    expect(attempts.rows[0].n).toBe('1');
    const b = await budgetRow();
    expect(Number(b?.reserved_usd)).toBe(0.6);

    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const dup = await claimReview(m2, { extra: { externalRunId: 'fixed-run-id' } });
    expect(dup.status).toBe(201);
    const dupRunId = (dup.body.run as { id: number }).id;
    const reservedBefore = Number((await budgetRow())?.reserved_usd);
    const m3 = await mkMission();
    await mkAuthorRun(m3);
    const retry = await claimReview(m3, { extra: { externalRunId: 'fixed-run-id' } });
    expect(retry.status).toBe(409);
    expect(retry.body.error).toBe('run_exists');
    expect(retry.body.externalRunId).toBe('fixed-run-id');
    expect(retry.body.runId).toBe(dupRunId);
    const b2 = await budgetRow();
    expect(Number(b2?.reserved_usd)).toBe(reservedBefore);
    const attempts3 = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM review_attempts WHERE mission_id = $1',
      [m3],
    );
    expect(attempts3.rows[0].n).toBe('0');
    const claims3 = await pool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM mission_claims WHERE mission_id = $1',
      [m3],
    );
    expect(claims3.rows[0].n).toBe('0');
  });

  // -------------------------------------------------------------------------
  // D — tentatives, incidents, backoff, escalade
  // -------------------------------------------------------------------------

  it('25. report body has no attempt field; unknown key is invalid_request', async () => {
    const { missionId, authorRunId, revision } = await activeReview();
    const bad = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
      attempt: 2,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_request');
  });

  it('26. tech_error without budget settles at the conservative reservation', async () => {
    const { missionId, claimId, attemptId, runId } = await activeReview();
    const out = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'opencode_unreachable',
    });
    expect(out.status).toBe(200);
    const s = out.body.reviewSession as Json;
    expect(s.state).toBe('TECH_ERROR');
    expect(s.verdict).toBeNull();
    expect(s.outcomeCode).toBe('opencode_unreachable');
    expect(s.finishedAt).not.toBeNull();
    expect((s.budget as Json).costUsd).toBe(0.6);
    expect((s.budget as Json).costSource).toBe('reservation_conservative');

    const counts = await pool.query<{ s: string; e: string }>(
      `SELECT (SELECT count(*)::text FROM summaries WHERE run_id = $1) AS s,
              (SELECT count(*)::text FROM evidence WHERE run_id = $1) AS e`,
      [runId],
    );
    expect(counts.rows[0]).toEqual({ s: '0', e: '0' });
    const att = await pool.query<{ technical_failures: string; verdicts: string; timeouts: string }>(
      `SELECT count(*) FILTER (WHERE state = 'TECH_ERROR')::text AS technical_failures,
              count(*) FILTER (WHERE state = 'VERDICT_RECORDED')::text AS verdicts,
              count(*) FILTER (WHERE state = 'TIMED_OUT')::text AS timeouts
       FROM review_attempts WHERE id = $1`,
      [attemptId],
    );
    expect(att.rows[0]).toEqual({ technical_failures: '1', verdicts: '0', timeouts: '0' });
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    expect((m.body.mission as Json).review_state).toBe('NONE');
    const ev = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM mission_events WHERE mission_id = $1 AND kind = 'review.attempt_closed'`,
      [missionId],
    );
    expect(ev.rows[0].n).toBe('1');
    const rev = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM execution_events WHERE run_id = $1 AND kind = 'review.attempt_closed'`,
      [runId],
    );
    expect(rev.rows[0].n).toBe('1');
  });

  it('27. timeout only from PROMPT_SENT', async () => {
    const missionId = await mkMission();
    await mkAuthorRun(missionId);
    const claim = await claimReview(missionId);
    const claimId = (claim.body.claim as { id: number }).id;
    const atClaimed = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'prompt_timeout',
    });
    expect(atClaimed.status).toBe(409);
    expect(atClaimed.body.error).toBe('review_attempt_state');
    expect(atClaimed.body.requested).toBe('TIMED_OUT');
    await recSession(missionId, 'SESSION_RECORDED');
    const atRecorded = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'prompt_timeout',
    });
    expect(atRecorded.status).toBe(409);
    await recSession(missionId, 'PROMPT_SENT');
    const ok = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'prompt_timeout',
    });
    expect(ok.status).toBe(200);
    expect((ok.body.reviewSession as Json).state).toBe('TIMED_OUT');
    const c = await pool.query<{ timeouts: string; verdicts: string }>(
      `SELECT count(*) FILTER (WHERE state = 'TIMED_OUT')::text AS timeouts,
              count(*) FILTER (WHERE state = 'VERDICT_RECORDED')::text AS verdicts
       FROM review_attempts WHERE mission_id = $1`,
      [missionId],
    );
    expect(c.rows[0]).toEqual({ timeouts: '1', verdicts: '0' });
  });

  it('28. superseded closes the attempt without touching verdict/incident counters', async () => {
    const { missionId, claimId } = await activeReview();
    const out = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'superseded',
      code: 'new_author_run',
    });
    expect(out.status).toBe(200);
    const s = out.body.reviewSession as Json;
    expect(s.state).toBe('SUPERSEDED');
    expect(s.verdict).toBeNull();
    const rel = await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', {
      reason: 'abandoned',
    });
    expect(rel.status).toBe(200);
    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reviewer-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('NONE');
    const counters = mission.review_attempts as Json;
    expect(counters.technicalFailures).toBe(0);
    expect(counters.timeouts).toBe(0);
    expect(counters.verdicts).toBe(0);
    expect(counters.total).toBe(1);
  });

  it('29-30. backoff blocks claim, expires, resets after verdict; pure backoff schedule', async () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => reviewBackoffSeconds(n))).toEqual([300, 600, 1200, 2400, 3600, 3600]);

    const { missionId, claimId } = await activeReview();
    await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'opencode_unreachable',
    });
    await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'failed' });
    const blocked = await claimReview(missionId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('review_backoff_active');
    expect(blocked.body.consecutiveIncidents).toBe(1);
    expect(Date.parse(String(blocked.body.nextEligibleAt))).toBeGreaterThan(Date.now());

    await backdateIncident(missionId);
    const retry = await claimReview(missionId);
    expect(retry.status).toBe(201);
    expect((retry.body.reviewSession as Json).state).toBe('CLAIMED');

    // a verdict resets consecutiveIncidents
    await recSession(missionId, 'SESSION_RECORDED');
    await recSession(missionId, 'PROMPT_SENT');
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: (await pool.query<{ id: number }>('SELECT id FROM execution_runs WHERE mission_id = $1 AND purpose IS DISTINCT FROM \'independent_review\' ORDER BY id DESC LIMIT 1', [missionId])).rows[0].id,
      reviewedRevision: `run:${(await pool.query<{ id: number }>('SELECT id FROM execution_runs WHERE mission_id = $1 AND purpose IS DISTINCT FROM \'independent_review\' ORDER BY id DESC LIMIT 1', [missionId])).rows[0].id}`,
    });
    expect(rep.status).toBe(201);
    const mAfter = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const counters = (mAfter.body.mission as Json).review_attempts as Json;
    expect(counters.consecutiveIncidents).toBe(0);
    expect(counters.verdicts).toBe(1);
  });

  it('31. three incidents escalate with incident_limit_reached and block claims', async () => {
    const missionId = await mkMission();
    const authorRunId = await mkAuthorRun(missionId);
    // 1: timeout after prompt
    let claim = await claimReview(missionId);
    expect(claim.status).toBe(201);
    await recSession(missionId, 'SESSION_RECORDED');
    await recSession(missionId, 'PROMPT_SENT');
    let claimId = (claim.body.claim as { id: number }).id;
    expect(
      (await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
        outcome: 'timeout',
        code: 'review_timeout',
      })).status,
    ).toBe(200);
    await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'failed' });
    await backdateIncident(missionId);
    // 2 & 3: tech errors from CLAIMED
    for (let i = 0; i < 2; i += 1) {
      claim = await claimReview(missionId);
      expect(claim.status).toBe(201);
      claimId = (claim.body.claim as { id: number }).id;
      expect(
        (await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
          outcome: 'tech_error',
          code: 'opencode_unreachable',
        })).status,
      ).toBe(200);
      await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'failed' });
      if (i === 0) await backdateIncident(missionId);
    }
    const mBefore = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const counters = (mBefore.body.mission as Json).review_attempts as Json;
    expect(counters.technicalFailures).toBe(2);
    expect(counters.timeouts).toBe(1);
    expect(counters.verdicts).toBe(0);
    expect(counters.total).toBe(3);
    expect(counters.escalated).toBe(true);
    expect(counters.escalationReason).toBe('incident_limit_reached');
    expect(counters.nextEligibleAt).toBeNull();

    await backdateIncident(missionId);
    const blocked = await claimReview(missionId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('review_attempts_exhausted');
    expect(blocked.body.reason).toBe('incident_limit_reached');
    expect(blocked.body.technicalFailures).toBe(2);
    expect(blocked.body.timeouts).toBe(1);
    expect(blocked.body.verdicts).toBe(0);

    const m = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.review_state).toBe('NONE');
    expect(mission.review_report_id).toBeNull();
    const reports = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM summaries WHERE type = 'review_report'`);
    expect(reports.rows[0].n).toBe('0');
    expect(authorRunId).toBeGreaterThan(0);
  });

  it('32. escalation reason priority is deterministic', () => {
    expect(escalationReasonFor(0, 3, 0)).toBe('technical_error_limit_reached');
    expect(escalationReasonFor(0, 0, 3)).toBe('timeout_limit_reached');
    expect(escalationReasonFor(3, 2, 1)).toBe('verdict_limit_reached');
    expect(escalationReasonFor(2, 2, 1)).toBe('incident_limit_reached');
    expect(escalationReasonFor(0, 1, 0)).toBeNull();
  });

  it('33-34. three verdicts on distinct author runs sharing the hash escalate; incidents do not consume the verdict cap', async () => {
    const missionId = await mkMission();
    for (let i = 0; i < 3; i += 1) {
      const authorRunId = await mkAuthorRun(missionId, { revision: HASH_A });
      const claim = await claimReview(missionId);
      expect(claim.status).toBe(201);
      const claimId = (claim.body.claim as { id: number }).id;
      await recSession(missionId, 'SESSION_RECORDED');
      await recSession(missionId, 'PROMPT_SENT');
      const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
        ...reportBody({
          verdict: i === 2 ? 'CHANGES_REQUIRED' : 'NEEDS_HUMAN',
          approvedScope: undefined,
          findings: [{ id: 'F1', severity: 'major', title: 'Écart', proofIds: ['P1'] }],
        }),
        reviewedRunId: authorRunId,
        reviewedRevision: HASH_A,
      });
      expect(rep.status).toBe(201);
      const rel = await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'completed' });
      expect(rel.status).toBe(200);
    }
    const sessions = await request('GET', `/api/v1/review-sessions?missionId=${missionId}&active=false&state=VERDICT_RECORDED`, 'reader-token');
    const list = sessions.body.reviewSessions as Json[];
    expect(list).toHaveLength(3);
    const mAfter = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const counters = (mAfter.body.mission as Json).review_attempts as Json;
    expect(counters.verdicts).toBe(3);
    expect(counters.escalated).toBe(true);
    expect(counters.escalationReason).toBe('verdict_limit_reached');

    const a4 = await mkAuthorRun(missionId, { revision: HASH_A });
    const blocked = await claimReview(missionId);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('review_attempts_exhausted');
    expect(blocked.body.reason).toBe('verdict_limit_reached');

    const a5 = await mkAuthorRun(missionId, { revision: HASH_B });
    const fresh = await claimReview(missionId);
    expect(fresh.status).toBe(201);
    expect(a4).toBeGreaterThan(0);
    expect(a5).toBeGreaterThan(a4);
  });

  it('34b. incidents do not consume verdicts and a verdict resets consecutive incidents', async () => {
    const missionId = await mkMission();
    const authorRunId = await mkAuthorRun(missionId, { revision: HASH_A });
    for (let i = 0; i < 2; i += 1) {
      const c = await claimReview(missionId);
      expect(c.status).toBe(201);
      const cid = (c.body.claim as { id: number }).id;
      await request('POST', `/api/v1/claims/${cid}/review-outcome`, 'reviewer-token', {
        outcome: 'tech_error',
        code: 'opencode_unreachable',
      });
      await request('POST', `/api/v1/claims/${cid}/release`, 'reviewer-token', { reason: 'failed' });
      await backdateIncident(missionId);
    }
    const c3 = await claimReview(missionId);
    expect(c3.status).toBe(201);
    const cid3 = (c3.body.claim as { id: number }).id;
    await recSession(missionId, 'SESSION_RECORDED');
    await recSession(missionId, 'PROMPT_SENT');
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: HASH_A,
    });
    expect(rep.status).toBe(201);
    const mAfter = await request('GET', `/api/v1/missions/${missionId}`, 'reader-token');
    const counters = (mAfter.body.mission as Json).review_attempts as Json;
    expect(counters.verdicts).toBe(1);
    expect(counters.technicalFailures).toBe(2);
    expect(counters.consecutiveIncidents).toBe(0);
    expect(counters.escalated).toBe(false);
    await request('POST', `/api/v1/claims/${cid3}/release`, 'reviewer-token', { reason: 'completed' });

    // another author run with the same hash can still receive a verdict
    const a2 = await mkAuthorRun(missionId, { revision: HASH_A });
    const c4 = await claimReview(missionId);
    expect(c4.status).toBe(201);
    expect(a2).toBeGreaterThan(authorRunId);
  });

  // -------------------------------------------------------------------------
  // E — budget
  // -------------------------------------------------------------------------

  it('35. claim budget validation and reservation', async () => {
    const missionId = await mkMission();
    await mkAuthorRun(missionId);
    for (const bad of [{ reservedCostUsd: 0 }, { reservedCostUsd: -1 }, { reservedCostUsd: 0.61 }, { reservedCostUsd: 'x' }, {}]) {
      const r = await claimReview(missionId, { extra: { reviewBudget: bad } });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_request');
    }
    const otherPurpose = await request('POST', `/api/v1/missions/${missionId}/claim`, 'author-token', {
      runtime: 'opencode',
      agent: 'author',
      externalSessionId: `s-${++seq}`,
      externalRunId: `r-${++seq}`,
      purpose: 'implementation',
      reviewBudget: { reservedCostUsd: 0.6 },
    });
    expect(otherPurpose.status).toBe(400);

    const ok = await claimReview(missionId);
    expect(ok.status).toBe(201);
    const att = await pool.query<{ reserved_cost_usd: string; budget_day: string }>(
      `SELECT reserved_cost_usd::text, to_char(budget_day, 'YYYY-MM-DD') AS budget_day
       FROM review_attempts WHERE mission_id = $1`,
      [missionId],
    );
    expect(Number(att.rows[0].reserved_cost_usd)).toBe(0.6);
    const b = await budgetRow();
    expect(att.rows[0].budget_day).toBe(b?.day);
    expect(Number(b?.reserved_usd)).toBe(0.6);
  });

  it('36. daily cap refuses a second reservation atomically', async () => {
    process.env.MISSION_HUB_REVIEW_DAILY_BUDGET_USD = '1.00';
    const m1 = await mkMission();
    await mkAuthorRun(m1);
    expect((await claimReview(m1)).status).toBe(201);
    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const runsBefore = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM execution_runs WHERE mission_id = $1', [m2]);
    const refused = await claimReview(m2);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('review_budget_exceeded');
    expect(refused.body.capUsd).toBe(1);
    expect(refused.body.reservedUsd).toBe(0.6);
    expect(refused.body.spentUsd).toBe(0);
    expect(refused.body.requestedUsd).toBe(0.6);
    expect(refused.body.remainingUsd).toBe(0.4);
    const runsAfter = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM execution_runs WHERE mission_id = $1', [m2]);
    expect(runsAfter.rows[0].n).toBe(runsBefore.rows[0].n);
    const claims = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM mission_claims WHERE mission_id = $1', [m2]);
    expect(claims.rows[0].n).toBe('0');
    const attempts = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM review_attempts WHERE mission_id = $1', [m2]);
    expect(attempts.rows[0].n).toBe('0');
  });

  it('37. review-budget read defaults, invalid day, and auth', async () => {
    const before = await request('GET', '/api/v1/review-budget', 'reader-token');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      capUsd: 5,
      maxReservationUsd: 0.6,
      reservedUsd: 0,
      spentUsd: 0,
      remainingUsd: 5,
      updatedAt: null,
    });
    expect(String(before.body.day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const rows = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM review_budget_days');
    expect(rows.rows[0].n).toBe('0');

    const m = await mkMission();
    await mkAuthorRun(m);
    expect((await claimReview(m)).status).toBe(201);
    const after = await request('GET', '/api/v1/review-budget', 'reader-token');
    expect(after.body.reservedUsd).toBe(0.6);
    expect(after.body.remainingUsd).toBe(4.4);
    expect(after.body.updatedAt).toBeTruthy();

    const bad = await request('GET', '/api/v1/review-budget?day=27-12-2026', 'reader-token');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_request' });
    for (const invalidDay of ['2026-02-31', '2026-13-01']) {
      const invalid = await request('GET', `/api/v1/review-budget?day=${invalidDay}`, 'reader-token');
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual({ error: 'invalid_request' });
    }
    const futureDay = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const future = await request('GET', `/api/v1/review-budget?day=${futureDay}`, 'reader-token');
    expect(future.status).toBe(200);
    expect(future.body.reservedUsd).toBe(0);
    const forbidden = await request('GET', '/api/v1/review-budget', 'missions-reader-token');
    expect(forbidden.status).toBe(403);
  });

  it('38. reasoning tokens enter the 5-term cost, evidence and registry', async () => {
    const { missionId, authorRunId, runId, revision } = await activeReview();
    const richBudget = {
      inputTokens: 20000,
      outputTokens: 1500,
      reasoningTokens: 4000,
      cacheReadTokens: 30000,
      cacheWriteTokens: 0,
      costUsd: 0.1215,
      costSource: 'calculated_from_tokens',
      providerReportedCostUsd: 0,
      pricing: {
        source: 'omniroute',
        retrievedAt: '2026-12-27T00:00:00.000Z',
        model: 'reasoning-model',
        provider: 'test-provider',
        ratesPerMillion: { input: 3, output: 15, reasoning: 7.5, cacheRead: 0.3, cacheWrite: 0 },
      },
    };
    const rep = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...reportBody({ budget: richBudget }),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });
    expect(rep.status).toBe(201);
    const rr = rep.body.reviewReport as Json;
    expect((rr.budget as Json).costUsd).toBe(0.1215);
    expect(rr.budgetEvidenceId).toBeTruthy();

    const att = await pool.query<{
      cost_usd: string; cost_computed_usd: string; cost_source: string; reasoning_tokens: number; pricing_json: Json;
    }>(
      `SELECT cost_usd::text, cost_computed_usd::text, cost_source, reasoning_tokens, pricing_json
       FROM review_attempts WHERE mission_id = $1`,
      [missionId],
    );
    expect(Number(att.rows[0].cost_usd)).toBe(0.1215);
    expect(Number(att.rows[0].cost_computed_usd)).toBe(0.1215);
    expect(att.rows[0].cost_source).toBe('calculated_from_tokens');
    expect(att.rows[0].reasoning_tokens).toBe(4000);
    expect((att.rows[0].pricing_json.ratesPerMillion as Json).reasoning).toBe(7.5);
    const b = await budgetRow();
    expect(Number(b?.reserved_usd)).toBe(0);
    expect(Number(b?.spent_usd)).toBe(0.1215);

    const evidence = await pool.query<{ id: number; type: string; uri: string; payload: Json }>(
      `SELECT id, kind AS type, uri, metadata_json AS payload FROM evidence WHERE run_id = $1 ORDER BY id`,
      [runId],
    );
    const budgetEv = evidence.rows.find((e) => e.type === 'review_budget');
    expect(budgetEv).toBeTruthy();
    expect(budgetEv?.payload.reasoningTokens).toBe(4000);
    expect((budgetEv?.payload.pricing as Json).ratesPerMillion).toMatchObject({ reasoning: 7.5 });
    expect(rr.budgetEvidenceId).toBe(budgetEv?.id);
    expect(evidence.rows.filter((e) => e.type === 'review_proof').length).toBe(2);

    const got = await request('GET', `/api/v1/review-reports/${rr.reportId}`, 'reader-token');
    const report = got.body.reviewReport as Json;
    expect((report.budget as Json).reasoningTokens).toBe(4000);
    expect(((report.budget as Json).pricing as Json).ratesPerMillion).toMatchObject({ reasoning: 7.5 });
    expect(report.budgetEvidenceId).toBe(budgetEv?.id);
  });

  it('39-40. budget cost mismatch, default reasoning rates, tolerance acceptance', async () => {
    const { missionId, authorRunId, claimId, attemptId, revision } = await activeReview();
    const body = () => ({
      ...reportBody(),
      reviewedRunId: authorRunId,
      reviewedRevision: revision,
    });

    // reasoning forgotten in cost
    const forgot = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...body(),
      budget: budget({
        inputTokens: 20000,
        outputTokens: 1500,
        reasoningTokens: 4000,
        cacheReadTokens: 30000,
        costUsd: 0.0915,
        pricing: {
          source: 'omniroute',
          retrievedAt: '2026-12-27T00:00:00.000Z',
          model: 'reasoning-model',
          ratesPerMillion: { input: 3, output: 15, reasoning: 7.5, cacheRead: 0.3, cacheWrite: 0 },
        },
      }),
    });
    expect(forgot.status).toBe(409);
    expect(forgot.body).toEqual({
      error: 'review_budget_invalid',
      reason: 'cost_mismatch',
      reportedUsd: 0.0915,
      computedUsd: 0.1215,
    });

    // incoherent cost
    const incoherent = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...body(),
      budget: budget({ costUsd: 0.2 }),
    });
    expect(incoherent.status).toBe(409);
    expect(incoherent.body.error).toBe('review_budget_invalid');
    expect(incoherent.body.reportedUsd).toBe(0.2);
    expect(incoherent.body.computedUsd).toBe(0.002125);

    const counts = await pool.query<{ s: string; e: string }>(
      `SELECT (SELECT count(*)::text FROM summaries) AS s, (SELECT count(*)::text FROM evidence) AS e`,
    );
    expect(counts.rows[0]).toEqual({ s: '0', e: '0' });
    const st = await pool.query<{ state: string }>('SELECT state FROM review_attempts WHERE id = $1', [attemptId]);
    expect(st.rows[0].state).toBe('PROMPT_SENT');
    const b0 = await budgetRow();
    expect(Number(b0?.reserved_usd)).toBe(0.6);
    expect(Number(b0?.spent_usd)).toBe(0);

    // negative reasoning tokens: 400
    const negative = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...body(),
      budget: budget({ reasoningTokens: -5 }),
    });
    expect(negative.status).toBe(400);

    // within tolerance accepted
    const within = await request('POST', `/api/v1/missions/${missionId}/review-report`, 'reviewer-token', {
      ...body(),
      budget: budget({ costUsd: 0.0022 }),
    });
    expect(within.status).toBe(201);
    const att = await pool.query<{ cost_usd: string; cost_computed_usd: string }>(
      'SELECT cost_usd::text, cost_computed_usd::text FROM review_attempts WHERE id = $1',
      [attemptId],
    );
    expect(Number(att.rows[0].cost_usd)).toBe(0.0022);
    expect(Number(att.rows[0].cost_computed_usd)).toBe(0.002125);
    await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'completed' });
  });

  it('39b. budget without reasoning fields defaults to zero and stays compatible', () => {
    const legacy = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      costUsd: 0.002025,
      costSource: 'calculated_from_tokens' as const,
      pricing: {
        source: 'omniroute',
        retrievedAt: '2026-12-27T00:00:00.000Z',
        model: 'legacy-model',
        ratesPerMillion: { input: 1, output: 2, reasoning: 0, cacheRead: 0.25, cacheWrite: 0 },
      },
    };
    const computed = computeReviewCost(legacy);
    expect(computed).toBeCloseTo(0.002025, 9);
    expect(validateActualBudget(legacy)).toEqual({ ok: true, computedUsd: 0.002025, costUsd: 0.002025 });
  });

  it('41. incident settlement with and without budget', async () => {
    const { claimId } = await activeReview();
    const timedOut = await request('POST', `/api/v1/claims/${claimId}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'review_timeout',
      budget: budget({
        inputTokens: 20000,
        outputTokens: 1500,
        reasoningTokens: 4000,
        cacheReadTokens: 30000,
        costUsd: 0.1215,
        pricing: {
          source: 'omniroute',
          retrievedAt: '2026-12-27T00:00:00.000Z',
          model: 'reasoning-model',
          ratesPerMillion: { input: 3, output: 15, reasoning: 7.5, cacheRead: 0.3, cacheWrite: 0 },
        },
      }),
    });
    expect(timedOut.status).toBe(200);
    const s = timedOut.body.reviewSession as Json;
    expect(s.state).toBe('TIMED_OUT');
    expect((s.budget as Json).costUsd).toBe(0.1215);
    expect((s.budget as Json).costSource).toBe('calculated_from_tokens');
    const b = await budgetRow();
    expect(Number(b?.reserved_usd)).toBe(0);
    expect(Number(b?.spent_usd)).toBe(0.1215);

    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const c2 = await claimReview(m2);
    const cid2 = (c2.body.claim as { id: number }).id;
    await recSession(m2, 'SESSION_RECORDED');
    await recSession(m2, 'PROMPT_SENT');
    const conserv = await request('POST', `/api/v1/claims/${cid2}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'review_timeout',
    });
    expect(conserv.status).toBe(200);
    const att = await pool.query<{ cost_usd: string; cost_source: string; cost_computed_usd: string | null; pricing_json: Json | null; reserved_cost_usd: string }>(
      `SELECT cost_usd::text, cost_source, cost_computed_usd, pricing_json, reserved_cost_usd::text
       FROM review_attempts WHERE claim_id = $1`,
      [cid2],
    );
    expect(Number(att.rows[0].reserved_cost_usd)).toBe(0.6);
    expect(Number(att.rows[0].cost_usd)).toBe(0.6);
    expect(att.rows[0].cost_source).toBe('reservation_conservative');
    expect(att.rows[0].cost_computed_usd).toBeNull();
    expect(att.rows[0].pricing_json).toBeNull();
    const b2 = await budgetRow();
    expect(Number(b2?.reserved_usd)).toBe(0);
    expect(Number(b2?.spent_usd)).toBe(0.7215);
  });

  it('42. pre-prompt failure billed 0 USD, zero tokens required, reservation released', async () => {
    const m0 = await mkMission();
    await mkAuthorRun(m0);
    const c0 = await claimReview(m0);
    const claimId0 = (c0.body.claim as { id: number }).id;
    const zeroBudget = () =>
      budget({
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        pricing: {
          source: 'omniroute',
          retrievedAt: '2026-12-27T00:00:00.000Z',
          model: 'priced-model',
          ratesPerMillion: { input: 1, output: 2, reasoning: 0.5, cacheRead: 0.25, cacheWrite: 0 },
        },
      });

    // costing 0.60 with zero tokens is refused, attempt stays CLAIMED, reservation intact
    const mismatch = await request('POST', `/api/v1/claims/${claimId0}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'session_record_failed',
      budget: { ...zeroBudget(), costUsd: 0.6 },
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toEqual({
      error: 'review_budget_invalid',
      reason: 'cost_mismatch',
      reportedUsd: 0.6,
      computedUsd: 0,
    });
    const still = await pool.query<{ state: string; finished_at: Date | null }>(
      'SELECT state, finished_at FROM review_attempts WHERE claim_id = $1',
      [claimId0],
    );
    expect(still.rows[0].state).toBe('CLAIMED');
    expect(still.rows[0].finished_at).toBeNull();
    // pricing missing -> 400
    const noPricing = await request('POST', `/api/v1/claims/${claimId0}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'session_record_failed',
      budget: { ...zeroBudget(), pricing: undefined },
    });
    expect(noPricing.status).toBe(400);
    // timeout from CLAIMED refused
    const badTimeout = await request('POST', `/api/v1/claims/${claimId0}/review-outcome`, 'reviewer-token', {
      outcome: 'timeout',
      code: 'x',
    });
    expect(badTimeout.status).toBe(409);

    const before = await budgetRow();
    expect(Number(before?.reserved_usd)).toBe(0.6);
    expect(Number(before?.spent_usd)).toBe(0);
    const ok = await request('POST', `/api/v1/claims/${claimId0}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'session_record_failed',
      budget: zeroBudget(),
    });
    expect(ok.status).toBe(200);
    const s = ok.body.reviewSession as Json;
    expect(s.state).toBe('TECH_ERROR');
    expect(s.verdict).toBeNull();
    expect((s.budget as Json).costUsd).toBe(0);
    expect((s.budget as Json).costSource).toBe('calculated_from_tokens');
    const att = await pool.query<{ cost_usd: string; cost_computed_usd: string; cost_source: string; reserved_cost_usd: string; pricing_json: Json; reasoning_tokens: number }>(
      `SELECT cost_usd::text, cost_computed_usd::text, cost_source, reserved_cost_usd::text, pricing_json, reasoning_tokens
       FROM review_attempts WHERE claim_id = $1`,
      [claimId0],
    );
    expect(Number(att.rows[0].cost_usd)).toBe(0);
    expect(Number(att.rows[0].cost_computed_usd)).toBe(0);
    expect(att.rows[0].cost_source).toBe('calculated_from_tokens');
    expect(Number(att.rows[0].reserved_cost_usd)).toBe(0.6);
    expect(att.rows[0].reasoning_tokens).toBe(0);
    expect((att.rows[0].pricing_json.ratesPerMillion as Json).reasoning).toBe(0.5);
    const after = await budgetRow();
    expect(Number(after?.reserved_usd)).toBe(0);
    expect(Number(after?.spent_usd)).toBe(0);
    const m0View = await request('GET', `/api/v1/missions/${m0}`, 'reader-token');
    const c0counters = (m0View.body.mission as Json).review_attempts as Json;
    expect(c0counters.technicalFailures).toBe(1);
    expect(c0counters.verdicts).toBe(0);

    // variant: tech_error after SESSION_RECORDED with prompt_send_failed
    const m1 = await mkMission();
    await mkAuthorRun(m1);
    const c1 = await claimReview(m1);
    const claimId1 = (c1.body.claim as { id: number }).id;
    expect((await recSession(m1, 'SESSION_RECORDED')).status).toBe(200);
    const ok2 = await request('POST', `/api/v1/claims/${claimId1}/review-outcome`, 'reviewer-token', {
      outcome: 'tech_error',
      code: 'prompt_send_failed',
      budget: zeroBudget(),
    });
    expect(ok2.status).toBe(200);
    expect(((ok2.body.reviewSession as Json).budget as Json).costUsd).toBe(0);
    const after2 = await budgetRow();
    expect(Number(after2?.reserved_usd)).toBe(0);
    expect(Number(after2?.spent_usd)).toBe(0);

    // after backoff a new claim is possible
    const rel = await request('POST', `/api/v1/claims/${claimId1}/release`, 'reviewer-token', { reason: 'failed' });
    expect(rel.status).toBe(200);
    await backdateIncident(m1);
    const retry = await claimReview(m1);
    expect(retry.status).toBe(201);
    const afterRetry = await budgetRow();
    expect(Number(afterRetry?.reserved_usd)).toBe(0.6);
  });

  it('43-44. overspend reservation settles, next claim sees remaining, cumulative reservations never negative', async () => {
    process.env.MISSION_HUB_REVIEW_DAILY_BUDGET_USD = '1.00';
    const m1 = await mkMission();
    const a1 = await mkAuthorRun(m1);
    const c1 = await claimReview(m1);
    expect(c1.status).toBe(201);
    const claimId = (c1.body.claim as { id: number }).id;
    await recSession(m1, 'SESSION_RECORDED');
    await recSession(m1, 'PROMPT_SENT');
    const overspend = await request('POST', `/api/v1/missions/${m1}/review-report`, 'reviewer-token', {
      ...reportBody({ budget: budget({ costUsd: 0.75 }) }),
      reviewedRunId: a1,
      reviewedRevision: `run:${a1}`,
    });
    // 0.75 vs computed 0.002125 is out of tolerance; use a real 0.75 computed budget instead
    expect(overspend.status).toBe(409);
    const expensive = budget({
      inputTokens: 250_000,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0.75,
      pricing: {
        source: 'omniroute',
        retrievedAt: '2026-12-27T00:00:00.000Z',
        model: 'expensive',
        ratesPerMillion: { input: 3, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    });
    const rep = await request('POST', `/api/v1/missions/${m1}/review-report`, 'reviewer-token', {
      ...reportBody({ budget: expensive }),
      reviewedRunId: a1,
      reviewedRevision: `run:${a1}`,
    });
    expect(rep.status).toBe(201);
    const b1 = await budgetRow();
    expect(Number(b1?.reserved_usd)).toBe(0);
    expect(Number(b1?.spent_usd)).toBe(0.75);
    expect(Number(b1?.spent_usd)).toBeLessThanOrEqual(Number(b1?.cap_usd));
    await request('POST', `/api/v1/claims/${claimId}/release`, 'reviewer-token', { reason: 'completed' });

    const budgetNow = await request('GET', '/api/v1/review-budget', 'reader-token');
    expect(budgetNow.body.remainingUsd).toBe(0.25);

    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const refused = await claimReview(m2);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('review_budget_exceeded');
    expect(refused.body.remainingUsd).toBe(0.25);
    expect(refused.body.capUsd).toBe(1);

    // remaining can be expressed below maxReservationUsd
    const read = await request('GET', '/api/v1/review-budget', 'reader-token');
    expect(read.body.remainingUsd).toBe(0.25);
    expect(read.body.maxReservationUsd).toBe(0.6);
  });

  it('44. cumulative reservations across two missions', async () => {
    process.env.MISSION_HUB_REVIEW_DAILY_BUDGET_USD = '1.50';
    const m1 = await mkMission();
    await mkAuthorRun(m1);
    expect((await claimReview(m1)).status).toBe(201);
    const m2 = await mkMission();
    await mkAuthorRun(m2);
    const c2 = await claimReview(m2);
    expect(c2.status).toBe(201);
    const b = await budgetRow();
    expect(Number(b?.reserved_usd)).toBe(1.2);
    const read = await request('GET', '/api/v1/review-budget', 'reader-token');
    expect(read.body.remainingUsd).toBe(0.3);
    expect(read.body.reservedUsd).toBe(1.2);
    const neg = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM review_budget_days WHERE reserved_usd < 0 OR spent_usd < 0');
    expect(neg.rows[0].n).toBe('0');
  });
});
