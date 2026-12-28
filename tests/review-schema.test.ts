import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

const databaseUrl = process.env.DATABASE_URL;

/**
 * Contrat v3.5 — tests 1 et 2 : schéma, enums, contraintes et index.
 * La base de test a rejoué les migrations 0001 → 0011 (`pnpm db:migrate`).
 */
describe.skipIf(!databaseUrl)('review_report v3.5 schema and constraints', () => {
  const pool = new Pool({ connectionString: databaseUrl });

  afterAll(async () => {
    await pool.end();
  });

  it('1. migration 0001→0011: enums appended, tables/columns present, revision format enforced', async () => {
    const migrations = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations ORDER BY version',
    );
    const versions = migrations.rows.map((r) => r.version);
    expect(versions[0]).toBe('0001_initial.sql');
    expect(versions.slice(-4)).toEqual([
      '0008_review_report_enum.sql',
      '0009_review_report_constraints.sql',
      '0010_execution_run_revision.sql',
      '0011_review_attempts_and_budget.sql',
    ]);

    const labels = async (typname: string) =>
      (
        await pool.query<{ label: string }>(
          `SELECT label::text AS label FROM unnest(enum_range(NULL::${typname})) AS label`,
        )
      ).rows.map((r) => r.label);

    const summaryType = await labels('summary_type');
    expect(summaryType[summaryType.length - 1]).toBe('review_report');
    expect(summaryType).toHaveLength(8);

    const reviewState = await labels('review_state');
    expect(reviewState[reviewState.length - 1]).toBe('STALE');
    expect(reviewState).toEqual(['NONE', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'STALE']);

    expect(await labels('review_attempt_state')).toEqual([
      'CLAIMED',
      'SESSION_RECORDED',
      'PROMPT_SENT',
      'VERDICT_RECORDED',
      'TECH_ERROR',
      'TIMED_OUT',
      'SUPERSEDED',
    ]);

    const tables = (
      await pool.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
      )
    ).rows.map((r) => r.tablename);
    expect(tables).toContain('review_attempts');
    expect(tables).toContain('review_budget_days');

    const columns = async (table: string) =>
      (
        await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
          `SELECT column_name, data_type, is_nullable
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          [table],
        )
      ).rows;

    const runColumns = await columns('execution_runs');
    expect(runColumns.find((c) => c.column_name === 'revision')?.data_type).toBe('text');

    const attemptColumns = await columns('review_attempts');
    const reasoning = attemptColumns.find((c) => c.column_name === 'reasoning_tokens');
    expect(reasoning?.data_type).toBe('integer');
    expect(reasoning?.is_nullable).toBe('YES');

    // CHECK execution_runs_revision_format
    for (const good of ['a'.repeat(40), 'b'.repeat(64), `sha256:${'c'.repeat(64)}`]) {
      const res = await pool.query(
        `SELECT ($1::text ~ '^(?:[0-9a-f]{40}|(?:sha256:)?[0-9a-f]{64})$') AS ok`,
        [good],
      );
      expect(res.rows[0].ok).toBe(true);
    }
    for (const bad of ['abc', 'sha256:short', 'A'.repeat(64)]) {
      const res = await pool.query(
        `SELECT ($1::text ~ '^(?:[0-9a-f]{40}|(?:sha256:)?[0-9a-f]{64})$') AS ok`,
        [bad],
      );
      expect(res.rows[0].ok).toBe(false);
    }

    const checks = await pool.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid IN ('execution_runs'::regclass, 'review_attempts'::regclass)
         AND contype = 'c'`,
    );
    expect(checks.rows.find((c) => c.conname === 'execution_runs_revision_format')?.def).toContain(
      'sha256:',
    );
    expect(checks.rows.find((c) => c.conname === 'review_attempts_nonneg_check')?.def).toContain(
      'reasoning_tokens',
    );
  });

  it('2. review_attempts constraints and unique indexes', async () => {
    const client = await pool.connect();
    const mission = await client.query<{ id: number }>(
      `INSERT INTO missions(title, status) VALUES ('schema-test', 'review') RETURNING id`,
    );
    const missionId = mission.rows[0].id;
    const session = await client.query<{ id: number }>(
      `INSERT INTO agent_sessions(client_id, runtime, agent, external_session_id)
       VALUES ('rev-schema', 'opencode', 'reviewer', 'rev-schema-session') RETURNING id`,
    );
    const author = await client.query<{ id: number }>(
      `INSERT INTO execution_runs(mission_id, session_id, client_id, runtime, agent, external_run_id, status)
       VALUES ($1, $2, 'author-schema', 'opencode', 'author', 'author-schema-run', 'COMPLETED') RETURNING id`,
      [missionId, session.rows[0].id],
    );
    const reviewRun = await client.query<{ id: number }>(
      `INSERT INTO execution_runs(mission_id, session_id, client_id, runtime, agent, external_run_id, purpose, status)
       VALUES ($1, $2, 'rev-schema', 'opencode', 'reviewer', 'rev-run', 'independent_review', 'RUNNING') RETURNING id`,
      [missionId, session.rows[0].id],
    );
    const claim = await client.query<{ id: number }>(
      `INSERT INTO mission_claims(mission_id, run_id, client_id, runtime, agent, lease_seconds, expires_at)
       VALUES ($1, $2, 'rev-schema', 'opencode', 'reviewer', 600, now() + interval '10 minutes') RETURNING id`,
      [missionId, reviewRun.rows[0].id],
    );

    const base = {
      mission: missionId,
      claim: claim.rows[0].id,
      run: reviewRun.rows[0].id,
      author: author.rows[0].id,
    };
    const insertAttempt = (overrides: Record<string, unknown>) => {
      const cols = Object.keys(overrides);
      const values = Object.values(overrides);
      const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
      return client.query(
        `INSERT INTO review_attempts(${cols.join(', ')}) VALUES (${placeholders})`,
        values,
      );
    };
    const baseRow = (extra: Record<string, unknown> = {}) => ({
      mission_id: base.mission,
      claim_id: base.claim,
      run_id: base.run,
      client_id: 'rev-schema',
      author_run_id: base.author,
      revision_key: `run:${base.author}`,
      prompt_key: `mhrv-schema-${Math.random()}`,
      reserved_cost_usd: 0.6,
      budget_day: '2026-12-27',
      ...extra,
    });

    await client.query('BEGIN');
    const expectRefused = async (sql: string, params: unknown[]) => {
      await client.query('SAVEPOINT sp');
      let failed = false;
      try {
        await client.query(sql, params);
      } catch {
        failed = true;
        await client.query('ROLLBACK TO SAVEPOINT sp');
      }
      expect(failed).toBe(true);
    };

    // VERDICT_RECORDED sans verdict
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, state, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6,'VERDICT_RECORDED',0.6,'2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-verdict'],
    );

    // PROMPT_SENT sans session
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, state, prompt_sent_at, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6,'PROMPT_SENT', now(), 0.6, '2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-nosession'],
    );
    // PROMPT_SENT sans prompt_sent_at
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, state, opencode_session_id, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6,'PROMPT_SENT', 'ses_1', 0.6, '2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-noprompt'],
    );
    // CLAIMED avec finished_at
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, state, finished_at, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6,'CLAIMED', now(), 0.6, '2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-finished'],
    );
    // reserved_cost_usd <= 0
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6, 0, '2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-zero'],
    );
    // cost_source hors valeurs
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, reserved_cost_usd, budget_day, cost_source)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6, 0.6, '2026-12-27', 'guess')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-cost'],
    );
    // reasoning_tokens = -1
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, reserved_cost_usd, budget_day, reasoning_tokens)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,$6, 0.6, '2026-12-27', -1)`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`, 'k-neg'],
    );

    // Insert valide, puis unicité (claim_id), (run_id), (prompt_key)
    const ok = await insertAttempt(baseRow({ prompt_key: 'k-ok' }));
    expect(ok.rowCount).toBe(1);
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,'k-dup-claim',0.6,'2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`],
    );
    await expectRefused(
      `INSERT INTO review_attempts(mission_id, claim_id, run_id, client_id, author_run_id, revision_key, prompt_key, reserved_cost_usd, budget_day)
       VALUES ($1,$2,$3,'rev-schema',$4,$5,'k-ok',0.6,'2026-12-27')`,
      [base.mission, base.claim, base.run, base.author, `run:${base.author}`],
    );

    const indexes = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'review_attempts'`,
    );
    const defs = indexes.rows.map((r) => r.indexdef).join('\n');
    expect(defs).toMatch(/UNIQUE.*\(claim_id\)/);
    expect(defs).toMatch(/UNIQUE.*\(run_id\)/);
    expect(defs).toMatch(/UNIQUE.*\(prompt_key\)/);

    await client.query('ROLLBACK');
    await client.query(
      `DELETE FROM mission_claims WHERE run_id IN (SELECT id FROM execution_runs WHERE mission_id = $1)`,
      [missionId],
    );
    await client.query('DELETE FROM execution_runs WHERE mission_id = $1', [missionId]);
    await client.query('DELETE FROM agent_sessions WHERE id = $1', [session.rows[0].id]);
    await client.query('DELETE FROM missions WHERE id = $1', [missionId]);
    client.release();
  });
});
