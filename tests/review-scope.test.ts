import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import type { ClientCredential, Scope } from '../src/auth/config.js';
import { MissionHubStore } from '../src/db/store.js';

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

const credentials: ClientCredential[] = [
  { clientId: 'author-client', token: 'author-token', scopes: new Set(AUTHOR_SCOPES) },
  { clientId: 'reviewer-client', token: 'reviewer-token', scopes: new Set(REVIEWER_SCOPES) },
  {
    clientId: 'reader-client',
    token: 'reader-token',
    scopes: new Set(['missions:read', 'runs:read', 'summaries:read'] as Scope[]),
  },
  { clientId: 'writer-only', token: 'writer-only-token', scopes: new Set(['runs:read', 'runs:write'] as Scope[]) },
  {
    clientId: 'summaries-only',
    token: 'summaries-only-token',
    scopes: new Set(['summaries:write', 'summaries:read'] as Scope[]),
  },
];

const PROMPT_SHA = 'c'.repeat(64);
const PROOF_SHA = 'd'.repeat(64);
const SESSION = 'ses_scope_1';

type Json = Record<string, unknown>;

function proofs() {
  return [
    { id: 'P1', kind: 'session_trace', label: 'Trace', uri: 'missionhub://trace/1', sha256: PROOF_SHA },
    { id: 'P2', kind: 'command_output', label: 'Tests', uri: 'missionhub://tests/1', sha256: PROOF_SHA },
  ];
}

function budget() {
  return {
    inputTokens: 1000,
    outputTokens: 500,
    reasoningTokens: 0,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    costUsd: 0.002025,
    costSource: 'calculated_from_tokens',
    pricing: {
      source: 'omniroute',
      retrievedAt: '2026-12-27T00:00:00.000Z',
      model: 'scope-model',
      ratesPerMillion: { input: 1, output: 2, reasoning: 0, cacheRead: 0.25, cacheWrite: 0 },
    },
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

describe.skipIf(!databaseUrl)('review_report v3.5 scope and regressions', () => {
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
    return { status: res.status, body: parsed, text };
  }

  async function active(opts: { token?: string } = {}) {
    const mission = await request('POST', '/api/v1/missions', 'author-token', {
      title: `Scope test ${++seq}`,
      status: 'review',
    });
    const missionId = (mission.body.mission as { id: number }).id;
    const run = await request('POST', '/api/v1/runs', 'author-token', {
      missionId,
      runtime: 'opencode',
      agent: 'author',
      externalSessionId: `as-${seq}`,
      externalRunId: `ar-${seq}`,
      purpose: 'implementation',
    });
    const authorRunId = (run.body.run as { id: number }).id;
    const done = await request('PATCH', `/api/v1/runs/${authorRunId}/status`, 'author-token', {
      status: 'COMPLETED',
      revision: `sha256:${'a'.repeat(64)}`,
    });
    expect(done.status).toBe(200);
    const revision = `sha256:${'a'.repeat(64)}`;
    const claim = await request('POST', `/api/v1/missions/${missionId}/claim`, opts.token ?? 'reviewer-token', {
      runtime: 'opencode',
      agent: 'reviewer',
      externalSessionId: `rs-${seq}`,
      externalRunId: `rr-${seq}`,
      purpose: 'independent_review',
      reviewBudget: { reservedCostUsd: 0.6 },
    });
    expect(claim.status).toBe(201);
    const claimId = (claim.body.claim as { id: number }).id;
    const reviewerRunId = (claim.body.run as { id: number }).id;
    for (const state of ['SESSION_RECORDED', 'PROMPT_SENT'] as const) {
      const s = await request('POST', `/api/v1/missions/${missionId}/review-session`, opts.token ?? 'reviewer-token', {
        session: SESSION,
        state,
        promptSha256: PROMPT_SHA,
      });
      expect(s.status).toBe(200);
    }
    return { missionId, authorRunId, claimId, reviewerRunId, revision };
  }

  async function writeReport(ctx: { missionId: number; authorRunId: number; revision: string }, body: Json, token = 'reviewer-token') {
    return request('POST', `/api/v1/missions/${ctx.missionId}/review-report`, token, {
      ...body,
      reviewedRunId: ctx.authorRunId,
      reviewedRevision: ctx.revision,
    });
  }

  async function noWrites() {
    const res = await pool.query<{ s: string; e: string; r: string }>(
      `SELECT (SELECT count(*)::text FROM summaries) AS s,
              (SELECT count(*)::text FROM evidence) AS e,
              (SELECT count(*)::text FROM mission_events WHERE kind = 'review.report_recorded') AS r`,
    );
    return res.rows[0];
  }

  it('45. report shape errors are 400 invalid_request (and never write)', async () => {
    const ctx = await active();
    const bad: Json[] = [
      (() => {
        const b = reportBody();
        delete (b as Json).scope;
        return b;
      })(),
      reportBody({ scope: { ...scopePass(), tests: undefined } }),
      reportBody({ scope: { ...scopePass(), tests: { result: 'maybe', summary: 'x', proofIds: [] } } }),
      reportBody({ scope: { ...scopePass(), tests: { result: 'pass', summary: '', proofIds: ['P1'] } } }),
      reportBody({ proofs: [] }),
      reportBody({ proofs: [{ id: 'P1', kind: 'file', label: 'x', uri: 'missionhub://f', sha256: 'short' }] }),
      reportBody({ approvedScope: { ...approvedScope(), extra: true } }),
      reportBody({ attempt: 2 }),
    ];
    for (let i = 0; i < bad.length; i += 1) {
      const res = await writeReport(ctx, bad[i]);
      expect(res.status, `case ${i}: ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('46. proofs are required for pass/fail areas and must exist', async () => {
    const ctx = await active();
    const noProof = await writeReport(
      ctx,
      reportBody({ scope: { ...scopePass(), tests: { result: 'pass', summary: 'Sans preuve', proofIds: [] } } }),
    );
    expect(noProof.status).toBe(409);
    expect(noProof.body).toMatchObject({
      error: 'review_report_invalid',
      reason: 'proof_required_for_result',
      area: 'tests',
    });

    const unknown = await writeReport(
      ctx,
      reportBody({ scope: { ...scopePass(), tests: { result: 'pass', summary: 'x', proofIds: ['PX'] } } }),
    );
    expect(unknown.status).toBe(409);
    expect(unknown.body).toMatchObject({ error: 'review_report_invalid', reason: 'unknown_proof_id', proofId: 'PX', area: 'tests' });

    const unknownNotVerified = await writeReport(
      ctx,
      reportBody({ scope: { ...scopePass(), runtime: { result: 'not_verified', summary: 'x', proofIds: ['PX'] } } }),
    );
    expect(unknownNotVerified.status).toBe(409);
    expect(unknownNotVerified.body).toMatchObject({ reason: 'unknown_proof_id', proofId: 'PX', area: 'runtime' });

    const unknownFinding = await writeReport(
      ctx,
      reportBody({
        verdict: 'CHANGES_REQUIRED',
        approvedScope: undefined,
        scope: { ...scopePass(), tests: { result: 'fail', summary: 'KO', proofIds: ['P2'] } },
        findings: [{ id: 'F1', severity: 'major', title: 'Écart', proofIds: ['PX'] }],
      }),
    );
    expect(unknownFinding.status).toBe(409);
    expect(unknownFinding.body).toMatchObject({ reason: 'unknown_proof_id', proofId: 'PX' });
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('47. APPROVED requires approvedScope', async () => {
    const ctx = await active();
    const res = await writeReport(ctx, reportBody({ approvedScope: undefined }));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'review_report_invalid', reason: 'approved_scope_required' });
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('48. APPROVED with a failing area is refused, with or without approvedScope', async () => {
    const ctx = await active();
    const withScope = await writeReport(
      ctx,
      reportBody({ scope: { ...scopePass(), runtime: { result: 'fail', summary: 'Crash', proofIds: ['P1'] } } }),
    );
    expect(withScope.status).toBe(409);
    expect(withScope.body).toMatchObject({ error: 'review_report_invalid', reason: 'approved_scope_has_fail', area: 'runtime' });
    const withoutScope = await writeReport(
      ctx,
      reportBody({
        approvedScope: undefined,
        scope: { ...scopePass(), tests: { result: 'fail', summary: 'KO', proofIds: ['P2'] } },
      }),
    );
    expect(withoutScope.status).toBe(409);
    expect(withoutScope.body).toMatchObject({ reason: 'approved_scope_has_fail', area: 'tests' });
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('49. approvedScope coherence: passed areas, exact excludedAreas complement, no duplicates', async () => {
    const ctx = await active();
    const notPassed = await writeReport(
      ctx,
      reportBody({ approvedScope: approvedScope({ areas: ['codeConformity', 'runtime'], excludedAreas: ['tests', 'acceptanceCriteria'] }) }),
    );
    expect(notPassed.status).toBe(409);
    expect(notPassed.body).toMatchObject({ error: 'review_report_invalid', reason: 'approved_area_not_passed', area: 'runtime' });

    const mismatch = await writeReport(
      ctx,
      reportBody({ approvedScope: approvedScope({ excludedAreas: ['tests', 'acceptanceCriteria'] }) }),
    );
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ error: 'review_report_invalid', reason: 'approved_excluded_areas_mismatch' });
    expect(mismatch.body.missing).toEqual(['runtime']);
    expect(mismatch.body.unexpected).toEqual(['tests', 'acceptanceCriteria']);

    const duplicate = await writeReport(
      ctx,
      reportBody({ approvedScope: approvedScope({ areas: ['codeConformity', 'codeConformity', 'tests', 'acceptanceCriteria'] }) }),
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ reason: 'approved_scope_invalid', detail: 'duplicate_area' });

    const emptyExcluded = await writeReport(ctx, reportBody({ approvedScope: approvedScope({ excluded: [] }) }));
    expect(emptyExcluded.status).toBe(400);
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('50. approvedScope is forbidden outside APPROVED', async () => {
    const ctx = await active();
    const changes = await writeReport(
      ctx,
      reportBody({
        verdict: 'CHANGES_REQUIRED',
        findings: [{ id: 'F1', severity: 'major', title: 'Écart', proofIds: ['P1'] }],
      }),
    );
    expect(changes.status).toBe(409);
    expect(changes.body).toMatchObject({ error: 'review_report_invalid', reason: 'approved_scope_not_allowed' });
    const human = await writeReport(ctx, reportBody({ verdict: 'NEEDS_HUMAN' }));
    expect(human.status).toBe(409);
    expect(human.body).toMatchObject({ reason: 'approved_scope_not_allowed' });
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('51. valid APPROVED scope is accepted and recorded', async () => {
    const ctx = await active();
    const res = await writeReport(ctx, reportBody());
    expect(res.status).toBe(201);
    const rr = res.body.reviewReport as Json;
    expect(rr.reviewState).toBe('APPROVED');
    const m = await request('GET', `/api/v1/missions/${ctx.missionId}`, 'reader-token');
    const mission = m.body.mission as Json;
    expect(mission.status).toBe('review');
    expect(mission.review_state).toBe('APPROVED');
    expect(mission.review_is_current).toBe(true);
    const summary = await pool.query<{ metadata_json: Json }>(
      `SELECT metadata_json FROM summaries WHERE type = 'review_report'`,
    );
    const meta = summary.rows[0].metadata_json;
    expect(meta.verdict).toBe('APPROVED');
    expect((meta.scope as Json).runtime).toMatchObject({ result: 'not_verified', proofIds: [] });
    expect(meta.approvedScope).toEqual(approvedScope());
  });

  it('52. CHANGES_REQUIRED projects REJECTED and NEEDS_HUMAN projects PENDING_APPROVAL, mission stays review', async () => {
    const ctx = await active();
    const changes = await writeReport(
      ctx,
      reportBody({
        verdict: 'CHANGES_REQUIRED',
        approvedScope: undefined,
        scope: { ...scopePass(), tests: { result: 'fail', summary: 'KO', proofIds: ['P2'] } },
        findings: [{ id: 'F1', severity: 'major', title: 'Écart', proofIds: ['P2'] }],
      }),
    );
    expect(changes.status).toBe(201);
    expect((changes.body.reviewReport as Json).reviewState).toBe('REJECTED');
    const m1 = await request('GET', `/api/v1/missions/${ctx.missionId}`, 'reader-token');
    expect((m1.body.mission as Json).review_state).toBe('REJECTED');
    expect((m1.body.mission as Json).status).toBe('review');

    const ctx2 = await active();
    const human = await writeReport(
      ctx2,
      reportBody({
        verdict: 'NEEDS_HUMAN',
        approvedScope: undefined,
        scope: { ...scopePass(), runtime: { result: 'fail', summary: 'Crash', proofIds: ['P1'] } },
      }),
    );
    expect(human.status).toBe(201);
    expect((human.body.reviewReport as Json).reviewState).toBe('PENDING_APPROVAL');
    const m2 = await request('GET', `/api/v1/missions/${ctx2.missionId}`, 'reader-token');
    expect((m2.body.mission as Json).review_state).toBe('PENDING_APPROVAL');
    expect((m2.body.mission as Json).status).toBe('review');
  });

  it('57. generic summary paths refuse review_report and reviewer_validated', async () => {
    const ctx = await active();
    for (const type of ['review_report', 'reviewer_validated']) {
      const res = await request('POST', `/api/v1/runs/${ctx.reviewerRunId}/summaries`, 'reviewer-token', {
        type,
        content: 'Tentative par le chemin générique',
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'summary_type_reserved', type });
      expect(typeof res.body.use).toBe('string');
    }
    const count = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM summaries`);
    expect(count.rows[0].n).toBe('0');
  });

  it('58a. self_review is refused when the reviewer owns the reviewed run', async () => {
    const ctx = await active({ token: 'author-token' });
    const res = await writeReport(ctx, reportBody(), 'author-token');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('self_review');
    expect(res.body.missionId).toBe(ctx.missionId);
    expect(res.body.reviewedRunId).toBe(ctx.authorRunId);
    expect(res.body.clientId).toBe('author-client');
    expect(await noWrites()).toEqual({ s: '0', e: '0', r: '0' });
  });

  it('58b. scopes are enforced on the new routes', async () => {
    const ctx = await active();
    const body = reportBody();
    const noSummaryWrite = await request('POST', `/api/v1/missions/${ctx.missionId}/review-report`, 'writer-only-token', {
      ...body,
      reviewedRunId: ctx.authorRunId,
      reviewedRevision: ctx.revision,
    });
    expect(noSummaryWrite.status).toBe(403);

    const summariesOnly = await request('POST', `/api/v1/missions/${ctx.missionId}/review-session`, 'summaries-only-token', {
      session: SESSION,
      state: 'SESSION_RECORDED',
      promptSha256: PROMPT_SHA,
    });
    expect(summariesOnly.status).toBe(403);
    const outcome = await request('POST', `/api/v1/claims/${ctx.claimId}/review-outcome`, 'summaries-only-token', {
      outcome: 'tech_error',
      code: 'x',
    });
    expect(outcome.status).toBe(403);

    const writerSessions = await request('GET', '/api/v1/review-sessions', 'writer-only-token');
    expect(writerSessions.status).toBe(200);
    const writerBudget = await request('GET', '/api/v1/review-budget', 'writer-only-token');
    expect(writerBudget.status).toBe(200);
    const writerSessionsForbidden = await request('GET', '/api/v1/review-sessions', 'summaries-only-token');
    expect(writerSessionsForbidden.status).toBe(403);

    const report = await writeReport(ctx, body);
    expect(report.status).toBe(201);
    const reportId = (report.body.reviewReport as Json).reportId;
    const noSummaryRead = await request('GET', `/api/v1/review-reports/${reportId}`, 'writer-only-token');
    expect(noSummaryRead.status).toBe(403);
    const readOk = await request('GET', `/api/v1/review-reports/${reportId}`, 'reader-token');
    expect(readOk.status).toBe(200);
    const writerBudgetDay = await request('GET', '/api/v1/review-budget?day=bad', 'writer-only-token');
    expect(writerBudgetDay.status).toBe(400);
    const writerSessionsBad = await request('GET', '/api/v1/review-sessions?limit=0', 'writer-only-token');
    expect(writerSessionsBad.status).toBe(400);
    const notFound = await request('GET', '/api/v1/review-reports/999999', 'reader-token');
    expect(notFound.status).toBe(404);
  });

  it('58c. MCP exposes 38 tools including the six review tools', async () => {
    const res = await app.request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Host: 'localhost',
        Authorization: 'Bearer reader-token',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const jsonLine = raw.split('\n').find((l) => l.startsWith('data: '));
    const payload = (jsonLine ? JSON.parse(jsonLine.slice(6)) : JSON.parse(raw)) as {
      result?: { tools?: { name: string }[] };
    };
    const names = (payload.result?.tools ?? []).map((t) => t.name);
    expect(names).toHaveLength(38);
    for (const name of [
      'reviews.get',
      'reviews.getBudget',
      'reviews.listSessions',
      'missions.reviewSession',
      'missions.reviewOutcome',
      'missions.reviewReport',
    ]) {
      expect(names).toContain(name);
    }
  });
});
