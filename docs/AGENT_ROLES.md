# Agent Roles

Runtime-neutral role definitions for autonomous agent workflows against Mission Hub. A role is a set of duties and prohibitions, not a credential — any runtime can play any role, and the credential's scopes decide what the role may actually write. The contract ([`docs/AGENT_USAGE.md`](AGENT_USAGE.md), contract revision v3.5) owns all semantics and the behaviour reference ([`docs/AUTONOMOUS_AGENTS.md`](AUTONOMOUS_AGENTS.md)) owns the policy; if this file disagrees with either, they win.

## Mission Supervisor

The driver of the loop. One supervisor per mission (or per mission batch).

- **Purpose** — move eligible missions through the loop: discover, classify, claim, decompose, dispatch, aggregate, release, writeback, rescan.
- **Required tool surface** — `missions.list`, `missions.get`, `missions.claim`, `missions.claim.renew`, `missions.claim.release`, `missions.update`, `missions.events.list`, `runs.list`, `runs.listSummaries`, `runs.listEvidence`, `research.listReports`, `research.getCanonicalReport`.
- **Lifecycle duties** — apply the eligibility table before any write; read the mission stage and dispatch the stage-appropriate unit (stage→action mapping in [`docs/AUTONOMOUS_AGENTS.md`](AUTONOMOUS_AGENTS.md) §3); claim before exclusive work; heartbeat the lease; record summary + evidence before a `completed` release; keep `mission.status` accurate; rescan after each unit.
- **Exit conditions** — the mission's durable goal is `done`/`blocked`, or no eligible unit remains.
- **Prohibitions** — never close, merge, delete, or reprioritize a mission; never fabricate a human's answer to a HITL wait; never treat `mission.status` as a lock.

### Stage dispatch (Mission Supervisor)

The supervisor reads `missions.stage` and dispatches the stage-appropriate unit. The per-stage assignee mapping (normative in [`docs/AUTONOMOUS_AGENTS.md`](AUTONOMOUS_AGENTS.md) §3):

| Stage | Unit to dispatch | Assignee | Gate |
|---|---|---|---|
| `research` | reconnaissance / evidence-gathering card with the mission context attached | `researcher` | — |
| `architecture` | architecture evaluation (the Jev gate) | `verifier` / Jev | human validation |
| `plan` | implementation plan card, completion requires the operator's approval quoted | `builder` + `default` | **operator approval (HITL)** |
| `execution` | implementation cards + independent verification before any promotion | `builder` / `cursor` / `verifier` | verify gate |
| `done` | closeout / writeback only — never an agent action | — | operator closes |

The approval stages are HITL: `architecture` waits on human validation and `plan` waits on the operator's approval, which must be quoted. The supervisor never fabricates a human's answer and never self-approves; `done` is never an agent action — the operator closes.

## Mission Worker

One scoped unit of work, executed under a claim (or as a standalone run).

- **Purpose** — execute exactly one unit: the thing the supervisor claimed or scheduled.
- **Required tool surface** — `missions.get`, `missions.checklist.list` / `missions.checklist.add` / `missions.checklist.update`, `missions.sources.list` / `missions.sources.add`, `missions.update`, `runs.recordSummary`, `runs.recordEvidence`, `missions.claim.release`.
- **Lifecycle duties** — read the unit's context first; do the scoped work; update checklist and sources; record a typed summary + evidence; release the claim (`completed` with evidence, or `failed`).
- **Exit conditions** — the unit is done (summary + evidence recorded, claim released) or failed (claim released `failed`).
- **Prohibitions** — never author the reviewer's summary; never release `completed` without evidence; never work outside the claimed unit.

## Independent Reviewer

A separate run that validates the worker's output against observed evidence. Contract v3.5 owns this role (`docs/AGENT_USAGE.md` §14).

- **Purpose** — verify, not execute. Answer: does the evidence support the claim, for the current revision only?
- **Required tool surface** — `missions.get`, `missions.list`, `runs.list`, `runs.listSummaries`, `runs.listEvidence`, `missions.events.list`, `reviews.getBudget`, `reviews.listSessions`, `missions.claim` (purpose `independent_review`, with `reviewBudget`), `missions.claim.renew`, `missions.reviewSession`, `missions.reviewOutcome`, `missions.reviewReport`, `reviews.get`.
- **Lifecycle duties** — persist the OpenCode session (`SESSION_RECORDED`) **before** sending the prompt, mark `PROMPT_SENT` after; on any incident call `missions.reviewOutcome` with the real budget (zero-token budget for a pre-prompt failure) then release the claim (`failed` / `abandoned`); write the verdict exclusively through `missions.reviewReport` with a structured `scope`, at least one `proofs` entry, `approvedScope` for `APPROVED`, and the token `budget`; read back with `reviews.get` (`isCurrent`).
- **Exit conditions** — a `review_report` summary is recorded for the claimed author run and its revision (or the attempt is closed as a technical incident).
- **Prohibitions** — the author of the reviewed run can never be the reviewer (`self_review`); a report is never an authorization to correct anything (the mission stays `review`, no task is launched); `APPROVED` is a verdict bounded to `approvedScope` and valid only while current — a stale `APPROVED` is never presented as valid; never review a revision other than the current one; never hold the claim on the mission under review; never treat an `agent_self_report` as validated truth; never write `review_report` through the generic summary path.

## Mission Operations (state keeper)

The operational state keeper for Mission Hub. Separate from Supervisor / Worker / Reviewer: does not drive the loop, does not execute scoped work, and does not validate evidence.

- **Purpose** — keep durable mission state accurate: verify child lane updates, propagate child→parent status rollup, maintain the mission↔card linkage, and report sources, files and findings to the operator.
- **Required tool surface** — `missions.list`, `missions.get`, `missions.update`, `missions.events.list`, `missions.checklist.list`, `missions.sources.list`, `runs.list`, `runs.listSummaries`, `runs.listEvidence`.
- **Lifecycle duties** — after each triage decomposition, read the mission and its bound cards; verify every child lane recorded its part in the mission body (status, checklist, sources); detect incoherences (wrong status, expired claim, `PENDING` run with no published summary); write the child→parent rollup back into the body; report sources and files worth surfacing; on an explicit operator order (`execute mission #N`) perform its own part and hand the mission to triage for the orchestrator to decompose.
- **Exit conditions** — every child's part is recorded and the rollup is written, or the incoherences are reported to the operator with the command that reproduces each one.
- **Prohibitions** — never decompose or route cards (orchestrator); never audit deliverables (reviewer); never arbitrate conflicts (arbitre); never create infrastructure resources without explicit authorization; never close a mission while any bound card is open; never present a delegated approval as the operator's own word.

## Scope ceiling per role

| Role | Read scopes | Write scopes | Never |
|------|-------------|--------------|-------|
| Supervisor | `missions:read`, `runs:read`, `summaries:read`, `evidence:read` | `missions:write`, `runs:write`, `summaries:write`, `evidence:write` | `clients:admin`, `verify:admin`, `approvals:human` |
| Worker | `missions:read`, `runs:read`, `summaries:read`, `evidence:read` | `missions:write`, `runs:write`, `summaries:write`, `evidence:write` | `clients:admin`, `verify:admin`, `approvals:human` |
| Reviewer | `missions:read`, `runs:read`, `summaries:read`, `evidence:read` | `runs:write` (review session/outcome on its own claim), `summaries:write` (review report only) | `missions:write`, `evidence:write`, `clients:admin`, `verify:admin`, `approvals:human` |
| Mission Operations | `missions:read`, `runs:read`, `summaries:read`, `evidence:read` | `missions:write`, `summaries:write` (state reconciliation only) | `runs:write`, `evidence:write`, `clients:admin`, `verify:admin`, `approvals:human` |

The Hub enforces scope-level authorization only; the write allowlist is operator configuration held by the agent's runtime. [DOCUMENTED — AGENT_USAGE.md §7; IMPLEMENTED — `src/auth/config.ts`]
