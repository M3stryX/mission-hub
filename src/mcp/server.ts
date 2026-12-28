import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import pkg from '../../package.json' with { type: 'json' };
import { hasScopes, parseScopes, type Principal, type Scope } from '../auth/config.js';
import { CONTRACT_MCP_TOOL_DESCRIPTIONS } from '../contract/inventory.js';
import {
  ClaimAlreadyReleasedError,
  ClaimConflictError,
  ClaimExpiredError,
  ClaimFencedError,
  ClaimNotOwnedError,
  ClaimReleaseIncompleteError,
  ClaimReleaseInconsistentError,
  DuplicateSourcePathError,
  formatClaimConflictError,
  MAX_CLAIM_LEASE_SECONDS,
  MISSION_LIST_MAX_LIMIT,
  PlanNotOpenError,
  RunNotOwnedError,
  RunExistsError,
  SelfApprovalError,
  type MissionHubStore,
} from '../db/store.js';
import {
  isReviewError,
  RevisionImmutableError,
  SummaryTypeReservedError,
  type ReviewError,
} from '../db/review-store.js';
import {
  reviewAttemptStateSchema,
  reviewBudgetConfig,
  reviewBudgetReservationSchema,
  reviewDaySchema,
  reviewOutcomeBodySchema,
  reviewReportBodySchema,
  reviewSessionBodySchema,
  type ReviewReportBody,
} from '../review.js';

function toolResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: { result: value },
  };
}

function forbidden(required: readonly Scope[]) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: 'forbidden', required }),
      },
    ],
    isError: true,
  };
}

function toolError(error: string, extra: Record<string, unknown> = {}) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error, ...extra }),
      },
    ],
    isError: true,
  };
}

function requireScopes(
  principal: Principal,
  required: readonly Scope[],
): boolean {
  return hasScopes(principal, required);
}

function reviewFailure(error: ReviewError) {
  return toolError(error.code, error.payload);
}

const runPurposeSchema = z.enum([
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
]);

const summaryTypeSchema = z.enum([
  'agent_self_report',
  'research_report',
  'reviewer_validated',
  'operator_note',
  'plan_summary',
  'plan_approval',
  'jev_decision',
  'review_report',
]);

const missionStageSchema = z.enum([
  'research',
  'architecture',
  'plan',
  'execution',
  'done',
]);

const summaryMetadataSchema = z
  .object({
    schemaVersion: z.string().min(1).optional(),
    validatesSummaryId: z.number().int().positive().optional(),
    supersedesSummaryId: z.number().int().positive().optional(),
  })
  .passthrough();

const evidenceSourceTypeSchema = z.enum([
  'observed_runtime',
  'real_data',
  'code_config',
  'internal_doc',
  'external_primary',
  'external_community',
  'inference',
]);

const evidenceMetadataSchema = z
  .object({
    source_type: evidenceSourceTypeSchema.optional(),
    authority: z.string().min(1).optional(),
    observed_at: z.string().min(1).optional(),
    retrieved_at: z.string().min(1).optional(),
    version: z.string().min(1).optional(),
    supports: z.string().min(1).optional(),
    confidence: z.union([z.string().min(1), z.number().min(0).max(1)]).optional(),
    freshness: z.string().min(1).optional(),
    immutable: z.boolean().optional(),
    ref_type: z.string().min(1).optional(),
  })
  .passthrough();

export function buildMcpServer(
  store: MissionHubStore,
  principal: Principal,
): McpServer {
  const server = new McpServer({
    name: 'mission-hub',
    version: pkg.version,
  });

  server.registerTool(
    'missions.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.list'],
      inputSchema: z.object({
        query: z.string().optional(),
        status: z.string().optional(),
        stage: z.string().optional(),
        parentId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(MISSION_LIST_MAX_LIMIT).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    async ({ query, status, stage, parentId, limit, offset }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult(
            await store.listMissions({ query, status, stage, parentId, limit, offset }),
          )
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.get',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.get'],
      inputSchema: z.object({ id: z.number().int().positive() }),
    },
    async ({ id }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult(await store.getMission(id))
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.create',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.create'],
      inputSchema: z.object({
        title: z.string().min(1),
        body: z.string().nullable().optional(),
        status: z.string().optional(),
        stage: missionStageSchema.optional(),
        priority: z.number().int().min(1).max(5).optional(),
        parentId: z.number().int().positive().nullable().optional(),
        tags: z.string().nullable().optional(),
      }),
    },
    async (input) =>
      requireScopes(principal, ['missions:write'])
        ? toolResult(await store.createMission(input, principal.clientId))
        : forbidden(['missions:write']),
  );

  server.registerTool(
    'missions.update',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.update'],
      inputSchema: z.object({
        id: z.number().int().positive(),
        title: z.string().min(1).optional(),
        body: z.string().nullable().optional(),
        status: z.string().optional(),
        stage: missionStageSchema.optional(),
        priority: z.number().int().min(1).max(5).optional(),
        parentId: z.number().int().positive().nullable().optional(),
        tags: z.string().nullable().optional(),
        dueAt: z.string().nullable().optional(),
        source: z.string().nullable().optional(),
        recurrence: z.string().nullable().optional(),
      }),
    },
    async ({ id, ...input }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      const mission = await store.updateMission(id, input, principal.clientId);
      return mission
        ? toolResult(mission)
        : toolError('not_found', { id });
    },
  );

  server.registerTool(
    'missions.checklist.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.checklist.list'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult(await store.listChecklistItems(missionId))
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.checklist.add',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.checklist.add'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        item: z.string().min(1),
        position: z.number().int().min(0).optional(),
      }),
    },
    async ({ missionId, item, position }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      const row = await store.addChecklistItem(
        missionId,
        item,
        position,
        principal.clientId,
      );
      return row ? toolResult(row) : toolError('not_found', { missionId });
    },
  );

  server.registerTool(
    'missions.checklist.update',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.checklist.update'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        itemId: z.number().int().positive(),
        item: z.string().min(1).optional(),
        done: z.boolean().optional(),
        position: z.number().int().min(0).optional(),
      }),
    },
    async ({ missionId, itemId, item, done, position }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      const row = await store.updateChecklistItem(
        missionId,
        itemId,
        { item, done, position },
        principal.clientId,
      );
      return row
        ? toolResult(row)
        : toolError('not_found', { missionId, itemId });
    },
  );

  server.registerTool(
    'missions.checklist.remove',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.checklist.remove'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        itemId: z.number().int().positive(),
      }),
    },
    async ({ missionId, itemId }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      const row = await store.removeChecklistItem(
        missionId,
        itemId,
        principal.clientId,
      );
      return row
        ? toolResult(row)
        : toolError('not_found', { missionId, itemId });
    },
  );

  server.registerTool(
    'missions.sources.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.sources.list'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult(await store.listSources(missionId))
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.sources.add',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.sources.add'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        label: z.string().min(1),
        path: z.string().min(1),
        kind: z.enum(['doc', 'link']),
      }),
    },
    async ({ missionId, label, path, kind }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      try {
        const row = await store.addSource(
          missionId,
          { label, path, kind },
          principal.clientId,
        );
        return row ? toolResult(row) : toolError('not_found', { missionId });
      } catch (error) {
        if (error instanceof DuplicateSourcePathError) {
          return toolError('duplicate_source_path', { missionId, path });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'missions.sources.remove',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.sources.remove'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        sourceId: z.number().int().positive(),
      }),
    },
    async ({ missionId, sourceId }) => {
      if (!requireScopes(principal, ['missions:write'])) {
        return forbidden(['missions:write']);
      }
      const row = await store.removeSource(
        missionId,
        sourceId,
        principal.clientId,
      );
      return row
        ? toolResult(row)
        : toolError('not_found', { missionId, sourceId });
    },
  );

  server.registerTool(
    'missions.events.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.events.list'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult(await store.listMissionEvents(missionId))
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.claim.get',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.claim.get'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['missions:read'])
        ? toolResult({ claim: await store.getActiveClaim(missionId) })
        : forbidden(['missions:read']),
  );

  server.registerTool(
    'missions.claim',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.claim'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        runtime: z.string().min(1),
        agent: z.string().min(1),
        externalSessionId: z.string().min(1),
        externalRunId: z.string().min(1),
        leaseSeconds: z
          .number()
          .int()
          .positive()
          .max(MAX_CLAIM_LEASE_SECONDS)
          .optional(),
        correlationId: z.string().nullable().optional(),
        provider: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
        purpose: runPurposeSchema.nullable().optional(),
        delegatedClients: z.array(z.string().min(1)).max(10).optional(),
        reviewBudget: reviewBudgetReservationSchema.nullable().optional(),
      }),
    },
    async (input) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      const isReviewClaim = input.purpose === 'independent_review';
      const budgetInput = input.reviewBudget ?? null;
      if (isReviewClaim) {
        if (!budgetInput) return toolError('invalid_request');
        if (budgetInput.reservedCostUsd > reviewBudgetConfig().maxReservationUsd) {
          return toolError('invalid_request');
        }
      } else if (budgetInput) {
        return toolError('invalid_request');
      }
      try {
        const result = await store.claimMission(
          { ...input, reviewBudget: isReviewClaim ? budgetInput : null },
          principal.clientId,
        );
        return result
          ? toolResult(result)
          : toolError('not_found', { missionId: input.missionId });
      } catch (error) {
        if (isReviewError(error)) {
          return reviewFailure(error);
        }
        if (error instanceof ClaimConflictError) {
          return toolError('claim_conflict', {
            message: formatClaimConflictError(error),
            missionId: error.missionId,
            claimId: error.claimId,
          });
        }
        if (error instanceof RunExistsError) {
          return toolError('run_exists', {
            externalRunId: error.externalRunId,
            runId: error.runId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'missions.claim.renew',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.claim.renew'],
      inputSchema: z.object({
        claimId: z.number().int().positive(),
        leaseSeconds: z
          .number()
          .int()
          .positive()
          .max(MAX_CLAIM_LEASE_SECONDS)
          .optional(),
      }),
    },
    async ({ claimId, leaseSeconds }) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      try {
        const claim = await store.renewClaim(
          claimId,
          principal.clientId,
          leaseSeconds,
        );
        return claim
          ? toolResult({ claim })
          : toolError('not_found', { claimId });
      } catch (error) {
        if (error instanceof ClaimNotOwnedError) {
          return toolError('claim_not_owned', { claimId: error.claimId });
        }
        if (error instanceof ClaimExpiredError) {
          return toolError('claim_expired', { claimId: error.claimId });
        }
        if (error instanceof ClaimAlreadyReleasedError) {
          return toolError('claim_already_released', {
            claimId: error.claimId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'missions.claim.release',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.claim.release'],
      inputSchema: z.object({
        claimId: z.number().int().positive(),
        reason: z.enum(['completed', 'failed', 'abandoned']),
      }),
    },
    async ({ claimId, reason }) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      try {
        const claim = await store.releaseClaim(
          claimId,
          principal.clientId,
          reason,
        );
        return claim
          ? toolResult({ claim })
          : toolError('not_found', { claimId });
      } catch (error) {
        if (error instanceof ClaimNotOwnedError) {
          return toolError('claim_not_owned', { claimId: error.claimId });
        }
        if (error instanceof ClaimAlreadyReleasedError) {
          return toolError('claim_already_released', {
            claimId: error.claimId,
          });
        }
        if (error instanceof ClaimReleaseIncompleteError) {
          return toolError('claim_release_incomplete', {
            claimId: error.claimId,
            runId: error.runId,
            missing: error.missing,
          });
        }
        if (error instanceof ClaimReleaseInconsistentError) {
          return toolError('claim_release_inconsistent', {
            claimId: error.claimId,
            runId: error.runId,
            runStatus: error.runStatus,
            reason: error.reason,
          });
        }
        if (isReviewError(error)) {
          return reviewFailure(error);
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'runs.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.list'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        purpose: runPurposeSchema.optional(),
      }),
    },
    async ({ missionId, purpose }) =>
      requireScopes(principal, ['runs:read'])
        ? toolResult(await store.listRunsForMission(missionId, purpose))
        : forbidden(['runs:read']),
  );

  server.registerTool(
    'runs.create',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.create'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        runtime: z.string().min(1),
        agent: z.string().min(1),
        externalSessionId: z.string().min(1),
        externalRunId: z.string().min(1),
        correlationId: z.string().nullable().optional(),
        provider: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
        purpose: runPurposeSchema.nullable().optional(),
      }),
    },
    async (input) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      try {
        return toolResult(await store.createRun(input, principal.clientId));
      } catch (error) {
        if (error instanceof RunExistsError) {
          return toolError('run_exists', {
            externalRunId: error.externalRunId,
            runId: error.runId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'runs.updateStatus',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.updateStatus'],
      inputSchema: z.object({
        runId: z.number().int().positive(),
        status: z.enum(['PENDING', 'RUNNING', 'COMPLETED', 'FAILED']),
        reviewState: z
          .enum(['NONE', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'])
          .optional(),
        revision: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|(?:sha256:)?[0-9a-f]{64})$/)
          .nullable()
          .optional(),
      }),
    },
    async ({ runId, status, reviewState, revision }) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      try {
        return toolResult(
          await store.updateRunStatus(
            runId,
            status,
            reviewState,
            principal.clientId,
            revision,
          ),
        );
      } catch (error) {
        if (error instanceof RevisionImmutableError) {
          return toolError('revision_immutable', {
            runId: error.runId,
            currentRevision: error.revision,
          });
        }
        if (error instanceof ClaimFencedError) {
          return toolError('claim_fenced', {
            missionId: error.missionId,
            claimId: error.claimId,
          });
        }
        if (error instanceof RunNotOwnedError) {
          return toolError('run_not_owned', {
            runId: error.runId,
            ownerClientId: error.ownerClientId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'research.listReports',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['research.listReports'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['runs:read', 'summaries:read'])
        ? toolResult(await store.listResearchReportsForMission(missionId))
        : forbidden(['runs:read', 'summaries:read']),
  );

  server.registerTool(
    'research.getCanonicalReport',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['research.getCanonicalReport'],
      inputSchema: z.object({ missionId: z.number().int().positive() }),
    },
    async ({ missionId }) =>
      requireScopes(principal, ['runs:read', 'summaries:read'])
        ? toolResult(await store.getCanonicalResearchReport(missionId))
        : forbidden(['runs:read', 'summaries:read']),
  );

  server.registerTool(
    'runs.listEvents',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.listEvents'],
      inputSchema: z.object({ runId: z.number().int().positive() }),
    },
    async ({ runId }) =>
      requireScopes(principal, ['runs:read'])
        ? toolResult(await store.listRunEvents(runId))
        : forbidden(['runs:read']),
  );

  server.registerTool(
    'runs.recordSummary',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.recordSummary'],
      inputSchema: z.object({
        runId: z.number().int().positive(),
        type: summaryTypeSchema,
        content: z.string().min(1),
        metadata: summaryMetadataSchema.nullable().optional(),
      }),
    },
    async ({ runId, type, content, metadata }) => {
      if (!requireScopes(principal, ['summaries:write'])) {
        return forbidden(['summaries:write']);
      }
      if (type === 'plan_approval' && !requireScopes(principal, ['approvals:human'])) {
        return forbidden(['approvals:human']);
      }
      try {
        return toolResult(
          await store.addSummary(
            runId,
            type,
            content,
            principal.clientId,
            metadata ?? null,
          ),
        );
      } catch (error) {
        if (error instanceof SummaryTypeReservedError) {
          return toolError('summary_type_reserved', { type: error.type, use: error.use });
        }
        if (error instanceof ClaimFencedError) {
          return toolError('claim_fenced', {
            missionId: error.missionId,
            claimId: error.claimId,
          });
        }
        if (error instanceof RunNotOwnedError) {
          return toolError('run_not_owned', {
            runId: error.runId,
            ownerClientId: error.ownerClientId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'runs.listSummaries',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.listSummaries'],
      inputSchema: z.object({
        runId: z.number().int().positive(),
        type: summaryTypeSchema.optional(),
      }),
    },
    async ({ runId, type }) =>
      requireScopes(principal, ['summaries:read'])
        ? toolResult(await store.listSummaries(runId, type))
        : forbidden(['summaries:read']),
  );

  server.registerTool(
    'runs.recordEvidence',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.recordEvidence'],
      inputSchema: z.object({
        runId: z.number().int().positive(),
        kind: z.string().min(1),
        label: z.string().min(1),
        uri: z.string().min(1),
        metadata: evidenceMetadataSchema.nullable().optional(),
      }),
    },
    async ({ runId, kind, label, uri, metadata }) => {
      if (!requireScopes(principal, ['evidence:write'])) {
        return forbidden(['evidence:write']);
      }
      try {
        return toolResult(
          await store.addEvidence(
            runId,
            kind,
            label,
            uri,
            metadata ?? null,
            principal.clientId,
          ),
        );
      } catch (error) {
        if (error instanceof ClaimFencedError) {
          return toolError('claim_fenced', {
            missionId: error.missionId,
            claimId: error.claimId,
          });
        }
        if (error instanceof RunNotOwnedError) {
          return toolError('run_not_owned', {
            runId: error.runId,
            ownerClientId: error.ownerClientId,
          });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'runs.listEvidence',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['runs.listEvidence'],
      inputSchema: z.object({ runId: z.number().int().positive() }),
    },
    async ({ runId }) =>
      requireScopes(principal, ['evidence:read'])
        ? toolResult(await store.listEvidence(runId))
        : forbidden(['evidence:read']),
  );

  server.registerTool(
    'jev.listEvaluations',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['jev.listEvaluations'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        checkpoint: z.string().min(1).optional(),
      }),
    },
    async ({ missionId, checkpoint }) =>
      requireScopes(principal, ['runs:read', 'summaries:read'])
        ? toolResult(
            await store.listJevEvaluationsForMission(missionId, checkpoint),
          )
        : forbidden(['runs:read', 'summaries:read']),
  );

  server.registerTool(
    'jev.getGateStatus',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['jev.getGateStatus'],
      inputSchema: z.object({}),
    },
    async () =>
      requireScopes(principal, ['runs:read', 'summaries:read'])
        ? toolResult(await store.listJevEvaluations())
        : forbidden(['runs:read', 'summaries:read']),
  );

  server.registerTool(
    'missions.planApproval',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.planApproval'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        content: z.string().min(1),
        metadata: summaryMetadataSchema.nullable().optional(),
      }),
    },
    async ({ missionId, content, metadata }) => {
      if (!requireScopes(principal, ['approvals:human'])) {
        return forbidden(['approvals:human']);
      }
      try {
        const summary = await store.recordPlanApproval(
          missionId,
          content,
          principal.clientId,
          metadata ?? null,
        );
        return summary
          ? toolResult(summary)
          : toolError('not_found', { missionId });
      } catch (error) {
        if (error instanceof PlanNotOpenError) {
          return toolError('plan_not_open', { missionId });
        }
        if (error instanceof SelfApprovalError) {
          return toolError('self_approval', { missionId });
        }
        throw error;
      }
    },
  );

  // Client administration. `clients:admin` is admin-only: it is never part of
  // ALL_SERVICE_SCOPES, cannot be minted through `clients.create`, and cannot be
  // seeded from MISSION_HUB_CLIENTS_JSON. A service client therefore always
  // receives `forbidden` with `required: ["clients:admin"]` here, while the
  // bootstrap admin token reaches these tools (see `/mcp` in src/app.ts).
  server.registerTool(
    'clients.list',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['clients.list'],
      inputSchema: z.object({}),
    },
    async () =>
      requireScopes(principal, ['clients:admin'])
        ? toolResult(await store.listClients())
        : forbidden(['clients:admin']),
  );

  server.registerTool(
    'clients.create',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['clients.create'],
      inputSchema: z.object({
        clientId: z
          .string()
          .min(1)
          .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
        scopes: z.array(z.string()).min(1),
      }),
    },
    async ({ clientId, scopes }) => {
      if (!requireScopes(principal, ['clients:admin'])) {
        return forbidden(['clients:admin']);
      }
      let parsedScopes: Scope[];
      try {
        parsedScopes = parseScopes(scopes);
      } catch {
        return toolError('invalid_scopes', { scopes });
      }
      try {
        const created = await store.createClient(clientId, parsedScopes);
        return toolResult({ client: created.client, token: created.token });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (
          message.includes('api_clients_client_id_unique') ||
          message.includes('duplicate key')
        ) {
          return toolError('client_exists', { clientId });
        }
        throw error;
      }
    },
  );

  server.registerTool(
    'clients.revoke',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['clients.revoke'],
      inputSchema: z.object({ clientId: z.string().min(1) }),
    },
    async ({ clientId }) => {
      if (!requireScopes(principal, ['clients:admin'])) {
        return forbidden(['clients:admin']);
      }
      const client = await store.revokeClient(clientId);
      return client ? toolResult(client) : toolError('not_found', { clientId });
    },
  );

  // -------------------------------------------------------------------------
  // Contrat v3.5 — revue indépendante
  // -------------------------------------------------------------------------

  server.registerTool(
    'reviews.getBudget',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['reviews.getBudget'],
      inputSchema: z.object({ day: z.string().optional() }),
    },
    async ({ day }) => {
      if (!requireScopes(principal, ['runs:read'])) return forbidden(['runs:read']);
      if (day !== undefined && !reviewDaySchema.safeParse(day).success) {
        return toolError('invalid_request');
      }
      return toolResult(await store.getReviewBudget(day));
    },
  );

  server.registerTool(
    'reviews.listSessions',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['reviews.listSessions'],
      inputSchema: z.object({
        pendingRelease: z.boolean().optional(),
        active: z.boolean().optional(),
        missionId: z.number().int().positive().optional(),
        state: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    async (options) => {
      if (!requireScopes(principal, ['runs:read'])) return forbidden(['runs:read']);
      let state: string | undefined;
      if (options.state !== undefined) {
        const parsedState = reviewAttemptStateSchema.safeParse(options.state);
        if (!parsedState.success) return toolError('invalid_request');
        state = parsedState.data;
      }
      return toolResult(await store.listReviewSessions({ ...options, state }));
    },
  );

  server.registerTool(
    'missions.reviewSession',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.reviewSession'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        session: z.string().min(1),
        state: z.enum(['SESSION_RECORDED', 'PROMPT_SENT']),
        promptSha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    },
    async ({ missionId, ...body }) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      const parsed = reviewSessionBodySchema.safeParse(body);
      if (!parsed.success) return toolError('invalid_request');
      try {
        return toolResult({
          reviewSession: await store.recordReviewSession(missionId, parsed.data, principal.clientId),
        });
      } catch (error) {
        if (isReviewError(error)) return reviewFailure(error);
        throw error;
      }
    },
  );

  server.registerTool(
    'missions.reviewOutcome',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.reviewOutcome'],
      inputSchema: z.object({
        claimId: z.number().int().positive(),
        outcome: z.enum(['tech_error', 'timeout', 'superseded']),
        code: z.string().min(1),
        detail: z.string().optional(),
        budget: reviewOutcomeBodySchema.shape.budget,
      }),
    },
    async ({ claimId, ...body }) => {
      if (!requireScopes(principal, ['runs:write'])) {
        return forbidden(['runs:write']);
      }
      const parsed = reviewOutcomeBodySchema.safeParse(body);
      if (!parsed.success) return toolError('invalid_request');
      try {
        return toolResult({
          reviewSession: await store.recordReviewOutcome(claimId, parsed.data, principal.clientId),
        });
      } catch (error) {
        if (isReviewError(error)) return reviewFailure(error);
        throw error;
      }
    },
  );

  server.registerTool(
    'missions.reviewReport',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['missions.reviewReport'],
      inputSchema: z.object({
        missionId: z.number().int().positive(),
        ...reviewReportBodySchema.shape,
      }),
    },
    async ({ missionId, ...body }) => {
      if (!requireScopes(principal, ['summaries:write'])) {
        return forbidden(['summaries:write']);
      }
      const parsed = reviewReportBodySchema.safeParse(body);
      if (!parsed.success) return toolError('invalid_request');
      try {
        return toolResult(
          await store.recordReviewReport(
            missionId,
            parsed.data as unknown as ReviewReportBody,
            principal.clientId,
          ),
        );
      } catch (error) {
        if (isReviewError(error)) return reviewFailure(error);
        throw error;
      }
    },
  );

  server.registerTool(
    'reviews.get',
    {
      description: CONTRACT_MCP_TOOL_DESCRIPTIONS['reviews.get'],
      inputSchema: z.object({ reportId: z.number().int().positive() }),
    },
    async ({ reportId }) => {
      if (!requireScopes(principal, ['summaries:read'])) {
        return forbidden(['summaries:read']);
      }
      const result = await store.getReviewReport(reportId);
      return result ? toolResult(result) : toolError('not_found', { reportId });
    },
  );

  return server;
}
