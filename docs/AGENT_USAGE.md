# Mission Hub — Agent Usage Contract

Contract-Version: v3.5 (contract revision)  
Status: active  
Applies-to: REST `/api/v1/*` and MCP server `mission-hub`  
Skill pointer: personal/kit skill `mission-control` v3+ **must defer** to this document  
Related: CLAIM-01 (#195), USAGE-01 (#196), `docs/contract-inventory.json`, `AGENTS.md`

*Mission Hub 0.1.0 — contract revision 3.1.* The product version is `0.1.0`; `v3.2` is the agent contract/schema revision.

English only. Bump `Contract-Version` and `agentUsage.version` in the contract inventory together.

## 1. Purpose

Tell every agent client (Cursor, OpenCode, Hermes/Lyra, DSH/Vega, n8n) how to use Mission Hub without a bespoke mega-prompt or Hindsight as operational state.

## 2. State separation

| Layer | Field / table | Meaning |
|-------|---------------|---------|
| Business | `mission.status` | Durable goal state only (`backlog`…`done`/`blocked`). **Not a lock.** |
| Coordination | `mission_claims` | Temporary exclusive ownership with lease expiry |
| Execution | `execution_runs` | Transient run for one client/runtime/agent, optionally typed by `purpose` |

Never use `mission.status = in_progress` as a substitute for a claim.

## 3. SSOT boundaries

| System | Role |
|--------|------|
| **Mission Hub** | Operational SSOT for missions, claims, runs, checklist, sources, events, summaries, evidence |
| **n8n** | Dispatcher / integration / HITL — not claim SSOT |
| **Hindsight** | Memory and decisions — not mission/claim SSOT |
| **Kanban** | Ephemeral *how* (agent cards). Mission = durable *why* |

## 4. Canonical lifecycle

1. **Discover** — `missions.list` (bounded and paginated, see §4.1) / `missions.get` (full body); read checklist, sources, events.
2. **Claim** (when exclusive work is required) — `missions.claim` atomically creates session + `RUNNING` run + claim. One open claim per mission. Active foreign claim → `claim_conflict` (409).
3. **Heartbeat** — `missions.claim.renew` while working.
4. **Work** — update checklist/sources; keep business status and lifecycle stage accurate with `missions.update` (`status` + `stage`).
5. **Report** — before successful release: `runs.recordSummary` + `runs.recordEvidence`.
6. **Release** — `missions.claim.release`:
   - `completed` — requires ≥1 summary and ≥1 evidence; run → `COMPLETED` in the same transaction
   - `failed` / `abandoned` — run → `FAILED` (refuse if already `COMPLETED`)
7. **Close business state** — `missions.update` → `done` (or `blocked`/`review`) when the durable goal is finished.

### 4.1 Bounded listing — `missions.list` / `GET /api/v1/missions`

The listing never serializes full mission bodies. It is paginated and filterable on both surfaces; REST and MCP accept the same bounds under two spellings (`q` over REST, `query` over MCP — the other name is refused, not ignored).

| Parameter | REST | MCP | Default | Bounds |
|---|---|---|---|---|
| Text filter | `q` | `query` | — | PostgreSQL full-text over title + body |
| Business status | `status` | `status` | all | `backlog` \| `todo` \| `in_progress` \| `review` \| `done` \| `blocked` |
| Lifecycle stage | `stage` | `stage` | all | `research` \| `architecture` \| `plan` \| `execution` \| `done` |
| Parent mission | `parentId` | `parentId` | all | positive integer |
| Page size | `limit` | `limit` | 50 | 1–200 |
| Page offset | `offset` | `offset` | 0 | ≥ 0 |

Response shape, identical on both surfaces:

```json
{ "missions": [], "total": 368, "limit": 50, "offset": 0, "nextOffset": 50 }
```

Each row carries the mission metadata plus `body_excerpt` (first 200 characters of the body) and `body_length` — **never the full `body`**. Read one mission with `missions.get` when its body matters.

**Why the bounds exist.** Before them, the listing serialized every mission with its full body: 2 003 083 bytes for 368 missions, of which 86% was body text. That payload exceeds the 1 MiB server-sent-event ceiling of the MCP transport, so an unfiltered `missions.list` failed outright with `SSE stream failed: Server-sent event exceeded the 1048576 byte limit` (measured: 6 of 16 calls in a 48h window). Every parameter other than `q` used to be silently ignored, leaving a client no way to bound the response. An out-of-contract value is now refused with `400 invalid_request` instead.

### Standalone runs

`runs.create` is allowed without a claim (ad-hoc / verify fixtures). Prefer `missions.claim` when serialization matters — it already creates the run. Reuse `externalRunId` for idempotent retries (`UNIQUE(client_id, runtime, external_run_id)`). New runs may declare `purpose`: `research` | `implementation` | `runtime_verification` | `independent_review` | `incident_analysis` | `maintenance` | `migration` | `benchmark` | `other` | `architecture` (new in contract v1.2) | `planning` (new in contract v1.2) | `jev_gate` (new in contract v1.2). Legacy runs keep `purpose = null`; do not infer durable truth during migration.

### Expiry / reclaim / fencing

On reclaim of an expired claim, Hub:

1. Resolves claim → run → agent session
2. Records `claim.expiry_diagnosis` with cause in  
   `SESSION_CLOSED` | `SESSION_ABORTED` | `SESSION_STALE` | `RUN_ALREADY_TERMINAL` | `UNKNOWN`  
   (never invent a cause from “lease expired” alone; `RUNTIME_UNREACHABLE` reserved when a signal exists)
3. Terminalizes a non-terminal previous run (typically `FAILED`) and fences the previous owner (`claim_fenced` / 403 on further mutations)

## 5. Artifact rules

- **Checklist** — ordered gates; mutable.
- **Sources** — unique `(mission, path)`; prefer docs/links over stuffing the body.
- **Summaries** — `agent_self_report` | `research_report` | `operator_note` | `plan_summary` (new in contract v1.2) | `plan_approval` (new in contract v1.2) | `jev_decision` (new in contract v1.2) | `review_report` (new in contract v3.5, written only through `missions.reviewReport`). The generic writers (`runs.recordSummary` / `POST /api/v1/runs/:id/summaries`) refuse `review_report` and the legacy `reviewer_validated` with `409 summary_type_reserved`. A `research_report` is a run-owned research artifact, not automatically validated truth. A `plan_summary` is the mission's execution plan artifact; a `plan_approval` is written only through the `approvals:human` endpoint (see §12). A `jev_decision` is the recorded Jev-gate evaluation (see §13). Optional summary metadata may link provenance with `validatesSummaryId` or `supersedesSummaryId`.
- **Evidence** — `kind`, `label`, `uri`, optional `metadata`. Research-aware metadata may include `source_type` (`observed_runtime` | `real_data` | `code_config` | `internal_doc` | `external_primary` | `external_community` | `inference`), `authority`, `observed_at`, `retrieved_at`, `version`, `supports`, `confidence`, `freshness`, `immutable`, and `ref_type`. Unknown extra metadata remains allowed for backward compatibility; an invalid supplied `source_type` is rejected.
- **Events** — append-only audit; do not fabricate manually.

## 6. Research reports

Research remains inside the existing Mission → Run → Summary → Evidence graph. There is no separate research-report table or database.

- A research execution uses `execution_runs.purpose = research`.
- Its durable report uses `summary.type = research_report`.
- `research.listReports(missionId)` returns all matching reports newest first. Older reports remain visible.
- `research.getCanonicalReport(missionId)` returns the newest matching report. This derived selection is the canonical/current report; it does not copy report content into the mission body.
- Independent review stays a separate run (normally `purpose = independent_review`) and may write a `reviewer_validated` summary whose metadata points to the validated report with `validatesSummaryId`.
- Supersession is provenance, not deletion: a newer report may reference `supersedesSummaryId`; older reports stay queryable.
- Runtime evidence outranks docs/inference for current-state claims. An agent self-report is never promoted automatically to validated truth.

### Writeback compatibility

Existing writeback payloads remain valid because `purpose`, summary metadata, and research taxonomy metadata are optional. Research-aware writers should add:

- run `purpose`;
- summary `type = research_report` when emitting a research report;
- optional summary provenance metadata;
- evidence taxonomy metadata where applicable.

Legacy records remain unclassified unless a later explicit migration classifies them from authoritative evidence.

## 7. Scopes

Lifecycle maps to Bearer scopes: `missions:*`, `runs:*`, `summaries:*`, `evidence:*`.  
`clients:admin` = mint/revoke. `verify:admin` = staging-only fixture cleanup.  
`approvals:human` (new in contract v1.2) = record human plan approvals (`missions.planApproval` / `POST /api/v1/missions/:id/plan-approval`). It is **mint-forbidden** (`POST /admin/clients` rejects it) and **privileged**: no scope bundle grants it, and a scope stored on an `api_clients` row is dropped at authentication like any other privileged one. The only path is the operator allowlist **`MISSION_HUB_APPROVER_CLIENTS`** (comma-separated client ids): a client named there holds `approvals:human` and nothing more. The allowlist only promotes a client **declared in `MISSION_HUB_CLIENTS_JSON`**: a client resolved from the database never receives `approvals:human`, whatever its id or its stored scopes — otherwise a holder of `clients:admin` could mint a client under an allowlisted id and inherit the scope. `GET /health` reports **`approvers`** — the number of clients that can actually approve right now, counted as the intersection of the allowlist and the environment clients (never the ids). A deployment showing `approvers: 0` has a dead plan-approval route: every caller will answer `403 insufficient_scope`, and the boot line says so explicitly. An allowlisted id that matches no environment client is named in the boot line, because it would otherwise be exactly the silent `403` this mechanism exists to remove. Before the allowlist existed the scope was unreachable from every source, so the endpoint answered `403 insufficient_scope` to every principal — do not describe this scope as env-granted.

### Refusal contract

A request is refused by *why*, never by a single catch-all status:

| Status | Body | When |
|--------|------|------|
| `400` | `{ "error": "invalid_authorization" }` | an `Authorization` header was presented but does not parse as `Bearer <token>` |
| `401` | `{ "error": "unauthorized" }` | no credential presented, or the token resolves to no env client, no admin token and no active `api_clients` row (unknown or revoked) |
| `403` | `{ "error": "insufficient_scope", "required": ["<scope>"] }` | the credential resolves and simply lacks what the route needs |
| `403` | `{ "error": "invalid_host", "host": "<host>" }` | the `Host` header is not on the allowlist (the `/mcp` transport answers the same refusal in its own JSON-RPC envelope) |

`401` therefore means *this credential does not resolve here*. A caller holding a
valid token is never told to rotate it over a missing scope, and a mangled header
is named as such instead of being reported as bad credentials.
### Client administration over MCP

`clients:admin` reaches both surfaces:

| Surface | Create | List | Revoke |
|---------|--------|------|--------|
| REST | `POST /api/v1/admin/clients` | `GET /api/v1/admin/clients` | `POST /api/v1/admin/clients/:clientId/revoke` |
| MCP | `clients.create(clientId, scopes)` | `clients.list()` | `clients.revoke(clientId)` |

- The bootstrap admin token (`MISSION_HUB_ADMIN_TOKEN`, documented in `.env.example`) is the credential for these calls. It carries only `clients:admin`, so `/mcp` admits it explicitly for this surface; every other token still needs a service scope to open `/mcp`.
- A scoped service client **always** receives `forbidden` with `required: ["clients:admin"]` on all three tools — the tools stay listed (no hidden surface) so an agent can discover and report the missing scope.
- `clients.create` returns the plaintext token **once**; the server stores only its hash. Never paste that value into chat, a commit, or Hindsight — the same rule as §9. Store it in the consuming secret manager.
- Mint-forbidden scopes (`clients:admin`, `verify:admin`, `approvals:human`) are rejected with `invalid_scopes`; an existing `clientId` answers `client_exists`. `clients.revoke` on an unknown id answers `not_found`, and a revoked client's tokens stop authenticating.

## 8. Hosts

| Env | Host |
|-----|------|
| Production | `mission-hub.lan` |
| Staging | `mission-hub-staging.lan` |

Destructive verify (`verify:admin` + `MISSION_HUB_ALLOW_DESTRUCTIVE_VERIFY`) is staging-only — the flag is the only gate, and the deployment environment name does not enable it.

A request whose `Host` is not allowed is refused before any route runs: REST
answers `403 { "error": "invalid_host", "host": … }`, while `/mcp` answers in the
MCP transport's own JSON-RPC error envelope. `MISSION_HUB_ALLOWED_HOSTS`
(comma-separated) replaces the built-in list; a name that is not listed never
reaches a route.

## 9. Secrets

Never paste API tokens, Dokploy env dumps, or DB passwords into chat, PRs, or Hindsight. Rotate after any leak. Prefer status-only Dokploy fields when inspecting deploys.

## 10. Drift control

The machine inventory (`src/contract/inventory.ts` → `docs/contract-inventory.json`) includes:

- `agentUsage.version` / `agentUsage.path` — must match this file’s `Contract-Version`
- `mcpToolDescriptions` — must match MCP `registerTool` descriptions used at runtime

CI fails on drift. Changing lifecycle semantics requires bumping this contract version.

## 11. Client skill policy

Reusable skills (e.g. `mission-control`) may teach the workflow but **must not** fork semantics. If skill and this contract disagree, **this contract wins**.

**Autonomous Agent Kit pointer.** The kit documents (`docs/AUTONOMOUS_AGENTS.md` and siblings) teach the autonomous workflow but defer to this contract for all semantics; if the kit and this contract disagree, **this contract wins**. The kit never restates contract rules — it links here.

## 12. Lifecycle stages

`missions.stage` (enum `mission_stage`, default `research`, added by migration `0006`) records where a mission sits in the 5-stage lifecycle. At contract v3.2 it is part of the REST/MCP mission payload: read from `missions.get` / `missions.list`, set at create, and patchable via `missions.update` (REST + MCP). Stage *transitions* remain unguarded — no code path blocks a run, claim, or stage change yet.

| Stage | Run purpose | Artifact that proves the stage | Gate to the next stage (not yet enforced) |
|-------|-------------|-------------------------------|-------------------------------------------|
| `research` | `research` (existing) | canonical `research_report` + evidence | canonical research report exists |
| `architecture` | `architecture` (new in contract v1.2) | `jev_decision` summary + Jev evidence on a `jev_gate` run | canonical `jev_decision` recorded; `human_necessary` → operator validation |
| `plan` | `planning` (new in contract v1.2) | `plan_summary` + `plan_approval` | approval by a non-author human principal |
| `execution` | `implementation` (existing) | claim / release rules (existing) | existing claim/release semantics |
| `done` | — | checklist complete + run `COMPLETED` | — |

contract v3.2 limitations (OQ-7):

- No code path blocks a run, claim, or stage transition — the stage guards are still to come.
- `stage` is part of the REST/MCP mission payload from this contract revision (read + write); it adds no new persistence beyond migration `0006`.
- `mission.status` (business state) stays authoritative and is never derived from `stage`.

## 13. Jev gate (record/read only at contract v3.2)

An architecture run records its Jev evaluation as `summary_type = jev_decision` (metadata may carry `checkpoint`) on a `purpose = jev_gate` run, alongside evidence (kind `jev_evaluation`). At contract v3.2 Mission Hub stores and serves that evaluation; it does not evaluate or block anything — the gate itself is still to come.

| Surface | Endpoint / tool | Semantics |
|---------|-----------------|-----------|
| MCP | `jev.listEvaluations(missionId, checkpoint?)` | `jev_decision` summaries of one mission, newest first |
| REST | `GET /api/v1/missions/:id/jev-evaluations[?checkpoint=…]` | same rows, `{ evaluations: [...] }` |
| MCP | `jev.getGateStatus()` | unfiltered `jev_decision` rows across all missions |
| REST | `GET /api/v1/jev-gate` | same rows, `{ evaluations: [...] }` |
| MCP | `missions.planApproval(missionId, content)` | write `plan_approval` |
| REST | `POST /api/v1/missions/:id/plan-approval` | same writer (one shared store function) |

Plan-approval rules:

- Scope `approvals:human` is mandatory — `403 insufficient_scope` (`required: ["approvals:human"]`) without it; `401` when the credential does not resolve at all (absent, unknown or revoked).
- `409 plan_not_open` when the mission has no `purpose = planning` run yet (draft check only, no stage enforcement).
- `409 self_approval` when the caller is the author of that mission's `plan_summary`.
- `404` for an unknown mission id.

Plan approval is only **recorded** at contract v3.2: it does not auto-advance `missions.stage` — stage stays a manually-patched field via `missions.update`.

### Delegated run writes

A claim holder may name the clients it delegates to (`delegatedClients` on `missions.claim`,
`POST /api/v1/missions/:id/claim`). A delegated client may then record summaries and evidence on runs it
owns inside that mission while that claim is the active one. Rows live in `claim_delegations`
(`claim_id`, `client_id`), one migration `0007_claim_delegations.sql`.

- The permission is bound to the claim id, so releasing or expiring the claim removes it: the next claim
  starts with no delegations.
- A client that was never delegated is still fenced: `claim_fenced`, HTTP **403** on REST, `toolError` on
  MCP. The code refuses the write; it does not queue it.
- Naming the claim holder itself is ignored: a client is never its own delegate.
- **A run belongs to the client that created it** (`execution_runs.client_id`). A delegated client writes on
  its own runs only; writing into another client's run is refused with `run_not_owned` — HTTP **403** on
  REST, `toolError` on MCP, body `{ error, runId, ownerClientId }`. The rule holds with or without an active
  claim: a delegation opens the claim fence, it never grants ownership of a foreign run.
- There is **no claim-holder exception**: the holder's own claim run is created by `missions.claim` with the
  holder as owner, and `claim.release` only *counts* the summary/evidence already present on that run — it
  never appends. Measured in `claimMission` (a new run per claim, any expiry path included) and in
  `releaseClaim` (0 calls to the run guard).
- `claim_delegations.client_id` stores a client **identifier**, not a verified identity: an unknown id is
  accepted (deduped, trimmed, self excluded) and stays inert until a client with that id authenticates. If
  such a client is created while the claim is still active, the delegation becomes live. Delegate only ids
  you would grant `summaries:write` to.
- Consequence for approvals: a `plan_approval` recorded through the generic `runs.recordSummary` follows the
  same ownership rule. The dedicated path — `missions.planApproval` / `POST
  /api/v1/missions/:id/plan-approval` — is the cross-client one, since the approver does not own the
  planning run.

## 14. Independent review — `review_report` (contract v3.5)

Migrations `0008`–`0011`: `summary_type += review_report`, `review_state += STALE` (projection only, never written on a run), new enum `review_attempt_state`, tables `review_attempts` and `review_budget_days`, column `execution_runs.revision`. Six new routes and six new MCP tools (32 → 38).

### 14.1 The one write door — `missions.reviewReport` / `POST /api/v1/missions/:id/review-report`

Scope `summaries:write`. Never changes `missions.status` (the mission stays `review`), never launches a correction, never produces a task. `APPROVED` does not close the mission — a human still validates. Payload: `reviewedRunId`, `verdict` (`APPROVED` | `CHANGES_REQUIRED` | `NEEDS_HUMAN`), `reviewedRevision`, `session`, `content`, `findings`, `proofs` (≥ 1), `scope`, `approvedScope` (required iff `APPROVED`), `budget`. The report is carried by the reviewer's own run (the run of the caller's active claim); it is never a new table.

Verdict → `review_state`: `APPROVED` → `APPROVED`, `CHANGES_REQUIRED` → `REJECTED`, `NEEDS_HUMAN` → `PENDING_APPROVAL`.

Guard order (all in one transaction, first failure wins): mission (404 `not_found`, 409 `mission_not_in_review`), open claim (409 `claim_required`, 403 `claim_not_owned`, 409 `claim_expired`), reviewer run (409 `review_run_required`, 409 `claim_expired` when terminal), attempt (409 `review_attempt_missing`, 409 `review_attempt_state`, 409 `review_session_mismatch`), freshness (409 `reviewed_run_superseded`, 409 `reviewed_revision_mismatch`, 409 `reviewed_run_not_completed`), reviewed run (404 `reviewed_run_not_found`, 409 `reviewed_run_other_mission`, 409 `self_review`, 409 `invalid_review_target`), uniqueness (409 `review_already_recorded`), verdict cap (409 `review_attempts_exhausted reason=verdict_limit_reached`), scope rules (409 `review_report_invalid`), budget (409 `review_budget_invalid`).

`review_report_invalid.reason`: `unknown_proof_id`, `proof_required_for_result`, `approved_scope_required`, `approved_scope_not_allowed`, `approved_scope_has_fail`, `blocking_finding_contradicts_approved`, `approved_area_not_passed`, `approved_scope_invalid`, `approved_excluded_areas_mismatch`, `findings_required` (CHANGES_REQUIRED with zero findings).

Side effects: one `summaries` row (`type = review_report`, full metadata, `reviewCompletedAt` in `metadata.recordedAt`), one `evidence` row per proof (`kind = review_proof`, metadata carries `proofId`, `sha256`, `source_type` when the kind maps to one), one automatic `kind = review_budget` evidence, `review_attempts` → `VERDICT_RECORDED`, the budget reservation moves to spent at the recomputed cost, the reviewer run's `review_state`, events `run.summary_recorded` + `run.evidence_recorded` × n and the mission event `review.report_recorded`. Nothing is written on a refusal.

### 14.2 Freshness and projection

An **author run** is a mission run with `purpose IS DISTINCT FROM 'independent_review'` (any status). `current_author_run_id` is the author run with the greatest `id`; `current_revision` is `COALESCE(revision, 'run:' || id)`. A newer author run (even `RUNNING` or `PENDING`, even without a content change) stales the previous report. A report is **current** iff its `metadata.reviewedRunId = current_author_run_id` and `metadata.reviewedRevision = current_revision`.

`missions.get` / `missions.list` carry `review_state` (`NONE` | `PENDING_APPROVAL` | `APPROVED` | `REJECTED` | `STALE`), `review_is_current`, `review_report_id`, `review_completed_at`, `reviewed_run_id`, `reviewed_revision`, `current_author_run_id`, `current_revision`, and `review_attempts` (`total`, `verdicts`, `technicalFailures`, `timeouts`, `consecutiveIncidents`, `escalated`, `escalationReason`, `nextEligibleAt`). `review_state = 'APPROVED'` only when the latest report is current and its verdict is `APPROVED`: a stale `APPROVED` is shown `STALE`, never as valid. `reviews.get` / `GET /api/v1/review-reports/:id` recompute `isCurrent`, `currentAuthorRunId`, `currentRevision`, `supersededBy` on every read; the original `verdict` stays historical.

One report per reviewed run, ever: the unique index holds even when the report is `STALE`. A report staled by a new author run A2 does not block a claim on A2; a report already recorded for the current run blocks it immediately (`409 review_already_recorded`).

`runs.updateStatus` accepts an optional `revision` (40 hex, 64 hex or `sha256:` + 64 hex). It is immutable once set: an identical replay is a no-op (200), any different value is `409 revision_immutable {runId, currentRevision}`. A late declaration makes the previous report stale.

### 14.3 Attempts, session persistence and incidents

One `review_attempts` row per `independent_review` claim (`prompt_key = mhrv-m<missionId>-c<claimId>`), state machine `CLAIMED → SESSION_RECORDED → PROMPT_SENT → VERDICT_RECORDED` or terminal incident `TECH_ERROR` | `TIMED_OUT` | `SUPERSEDED`.

- `missions.reviewSession` / `POST /api/v1/missions/:id/review-session` (`runs:write`): `{session, state, promptSha256}` scoped to the caller's active claim. `SESSION_RECORDED` **must be persisted before** the prompt is sent (`send_async`); `PROMPT_SENT` is recorded after the prompt was accepted. `CLAIMED → PROMPT_SENT` is refused (`review_attempt_state`), an identical replay is a no-op, any different value is `409 review_session_conflict {recordedSession}`. A prompt is never sent twice for the same attempt.
- `missions.reviewOutcome` / `POST /api/v1/claims/:claimId/review-outcome` (`runs:write`): `{outcome: tech_error|timeout|superseded, code, detail?, budget?}` closes the attempt as an incident — `TECH_ERROR` | `TIMED_OUT` | `SUPERSEDED` — and never as a verdict; it can never yield `CHANGES_REQUIRED` or `REJECTED`. No summary row, no evidence, `verdict` stays null, `execution_runs.review_state` unchanged. `timeout` requires `PROMPT_SENT`. Without `budget` the reservation becomes the expense (`cost_source = reservation_conservative`, 0.60 USD default). With `budget` the cost is recomputed and validated; a zero-token budget with `costUsd: 0` settles at 0 USD and releases the full reservation (`calculated_from_tokens`); a non-zero `costUsd` with zero tokens is `409 review_budget_invalid {reason: 'cost_mismatch', reportedUsd, computedUsd: 0}` **before** any transition (attempt stays open, reservation held). Then release the claim (`failed` for `tech_error`/`timeout`, `abandoned` for `superseded`).
- `reviews.listSessions` / `GET /api/v1/review-sessions` (`runs:read`): `active=true` (default) lists open attempts for crash recovery; `pendingRelease=true` lists finished attempts whose claim is still open. Filters `missionId`, `state`, `limit` (1–200), `offset`; response `{reviewSessions, hasMore}`. `leaseExpired` is recomputed from the claim lease. On a `PENDING`/`RUNNING` reviewer run, `missions.claim.get` and `runs.list` add `reviewSession`.
- Reclaim after an expired lease closes the open attempt as `TECH_ERROR lease_expired` (conservative). `claim.release` on a review claim: `completed` requires the attempt in `VERDICT_RECORDED` (`409 review_verdict_required {claimId, attemptState}`); `failed`/`abandoned` close an open attempt as `TECH_ERROR` (`claim_released_failed` / `claim_released_abandoned`, or `lease_expired` when the lease was already over) — the dispatcher should therefore call `review-outcome` first and release afterwards; release without a prior `review-outcome` still closes the attempt.
- Counters per `(mission, revision_key)` — distinct author runs sharing the hash count together, an attempt on an older revision key does not count: `verdicts` max 3, `technicalFailures` max 3, `timeouts` max 3 (and incidents total max 3); past a cap `escalated: true` with `escalationReason` (`verdict_limit_reached` | `technical_error_limit_reached` | `timeout_limit_reached` | `incident_limit_reached`) and every claim is `409 review_attempts_exhausted {reason, verdicts, technicalFailures, timeouts}`. Before any verdict, consecutive incidents trigger a backoff 300 → 600 → 1200 → 2400 → 3600 s: `409 review_backoff_active {nextEligibleAt, consecutiveIncidents}` while `now < nextEligibleAt`. No incident ever produces `CHANGES_REQUIRED`; escalation stops claims and nothing else — it is not a correction.

### 14.4 Claim guards for `independent_review`

`missions.claim` / `POST /api/v1/missions/:id/claim` with `purpose = 'independent_review'` requires `reviewBudget: {reservedCostUsd}`, positive and ≤ `maxReservationUsd` (default 0.60 USD); missing or out-of-range → `400 invalid_request`; `reviewBudget` supplied for another purpose → `400 invalid_request`. Guards, evaluated in one transaction before any write and before closing an expired claim: `409 mission_not_in_review {missionId, status}`, `409 no_author_run {missionId}`, `409 reviewed_run_not_completed {reviewedRunId, status}` (the current author run must be `COMPLETED`), `409 review_already_recorded {reviewedRunId, reviewReportId}` (a report already exists for the current author run, even `STALE`), `409 review_attempts_exhausted`, `409 review_backoff_active`, `409 review_budget_exceeded`. On success the claim response adds `reviewSession`, and the mission event `claim.acquired` carries `reviewAttemptId`, `reservedCostUsd`, `budgetDay`, `promptKey`.

### 14.5 Budget

Server configuration (read at boot, positive numbers, invalid value refuses to start): `MISSION_HUB_REVIEW_MAX_RESERVATION_USD` (default **0.60**) and `MISSION_HUB_REVIEW_DAILY_BUDGET_USD` (default **5.00**). Both values confirmed for the pilot (Florian, 2026-12-27) and to be re-evaluated after it. Budget day is `(now() AT TIME ZONE 'Europe/Paris')::date`, computed in SQL. Amounts are `NUMERIC(12,6)`, rounded to the micro-dollar in responses. `reserved_usd = sum of open reservations`, `spent_usd` = settled cost (`costUsd` actual); `remainingUsd = capUsd - reservedUsd - spentUsd`.

`reviews.getBudget` / `GET /api/v1/review-budget[?day=YYYY-MM-DD]` (`runs:read`) returns `{day, capUsd, maxReservationUsd, reservedUsd, spentUsd, remainingUsd, updatedAt}` (zeroed figures for a day with no row, no row is created by a read). Refusal: `409 review_budget_exceeded {day, capUsd, reservedUsd, spentUsd, requestedUsd, remainingUsd}` — the claim is refused, the mission stays `review`.

Cost is recomputed from tokens with **five terms**: `inputTokens × input + outputTokens × output + reasoningTokens × reasoning + cacheReadTokens × cacheRead + cacheWriteTokens × cacheWrite`, rates per million (`pricing.ratesPerMillion`, `source`, `retrievedAt`, `model`), rounding at the micro-dollar. `reasoningTokens` and `ratesPerMillion.reasoning` default to **0**. `costUsd` is validated against the computed cost with tolerance `max(0.0001, 0.005 × computed)`, else `409 review_budget_invalid {reason: 'cost_mismatch', reportedUsd, computedUsd}`. `pricing_json` keeps the pricing and `providerReportedCostUsd` when supplied. The server does **not** verify the rates and stores the author's `revision` as declared.

The **80 % alert and the insufficient-balance policy are dispatcher-side only**: the server emits no alert and no event. The dispatcher reads `reviews.getBudget`; at `remainingUsd <= 0.20 × capUsd` it raises one alert per `(day, '80pct')` and only alerts again on a new `day`; while `remainingUsd < maxReservationUsd` it does not retry the claim every tick, never reduces `reservedCostUsd`, writes no transition, keeps the mission in `review`, and includes the `409 review_budget_exceeded` payload in the alert.

### 14.6 Error matrix (REST `{error, …}` / MCP `toolError(error, extra)`)

`invalid_request`, `unauthorized`, `insufficient_scope {required}`, `claim_not_owned {claimId}`, `not_found {missionId|claimId|reportId}`, `reviewed_run_not_found {reviewedRunId}`, `mission_not_in_review {missionId, status}`, `no_author_run {missionId}`, `reviewed_run_not_completed {reviewedRunId, status}`, `reviewed_run_superseded {reviewedRunId, currentAuthorRunId}`, `reviewed_revision_mismatch {reviewedRevision, currentRevision}`, `reviewed_run_other_mission {reviewedRunId, missionId}`, `self_review {missionId, reviewedRunId, clientId}`, `invalid_review_target {reviewedRunId, purpose}`, `review_already_recorded {reviewedRunId, reviewReportId}`, `claim_required {missionId}`, `claim_expired {claimId}`, `claim_already_released {claimId}`, `review_run_required {missionId, runId}`, `review_attempt_missing {claimId}`, `review_attempt_state {state, expected|requested}`, `review_attempt_closed {state}`, `review_session_mismatch {expectedSession}`, `review_session_conflict {recordedSession}`, `review_attempts_exhausted {reason, verdicts, technicalFailures, timeouts}`, `review_backoff_active {nextEligibleAt, consecutiveIncidents}`, `review_budget_exceeded {day, capUsd, reservedUsd, spentUsd, requestedUsd, remainingUsd}`, `review_budget_invalid {reason, reportedUsd, computedUsd}`, `review_report_invalid {reason, …}`, `review_verdict_required {claimId, attemptState}`, `summary_type_reserved {type}`, `revision_immutable {runId, currentRevision}`.
