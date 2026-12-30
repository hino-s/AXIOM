import { normalizeStatus } from "../../domain/status.ts";
import { isTransientLinearError, linearRequest } from "./client.ts";
import {
  ISSUE_STATUS_TARGET_QUERY,
  ISSUE_STATUS_UPDATE_MUTATION,
  TEAM_WORKFLOW_STATES_QUERY,
} from "./queries.ts";

const DEFAULT_TIMEOUT_MS = 10_000;
const WORKFLOW_STATE_CACHE_TTL_MS = 60 * 60 * 1_000;
const WORKFLOW_STATE_TYPES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"];

interface LinearRequestOptions {
  apiKey?: string;
  issueId?: string;
  teamId?: string;
  timeoutMs?: number;
}

interface CachedWorkflowState {
  id: string;
  name: string;
}

interface WorkflowState extends CachedWorkflowState {
  type: string;
  position: number;
}

interface WorkflowStateCacheEntry {
  expiresAt: number;
  states: CachedWorkflowState[];
}

const workflowStatesByTeam = new Map<string, WorkflowStateCacheEntry>();

export async function fetchLinearWorkflowStates(
  teamId: string,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS }: LinearRequestOptions,
): Promise<string[]> {
  if (!apiKey) throw new Error("Linear API key is not configured.");

  const data = await linearRequest<{
    team?: {
      states?: {
        nodes?: WorkflowState[];
      };
    };
  }>(apiKey, TEAM_WORKFLOW_STATES_QUERY, { id: teamId }, timeoutMs);
  if (!data.team) throw new Error(`Linear team not found: ${teamId}`);

  const workflowStates = [...(data.team.states?.nodes ?? [])].sort(
    (left, right) =>
      workflowStateTypeOrder(left.type) - workflowStateTypeOrder(right.type) ||
      left.position - right.position,
  );
  const states = workflowStates.map(({ name }) => name);
  if (states.length === 0) {
    throw new Error(`Linear team has no workflow states: ${teamId}`);
  }
  cacheWorkflowStates(
    teamId,
    workflowStates.map(({ id, name }) => ({ id, name })),
  );
  return states;
}

export class LinearStatusNotFoundError extends Error {
  constructor(issueIdentifier: string, statusName: string) {
    super(`Linear status not found for ${issueIdentifier}: ${statusName}`);
  }
}

export class LinearApiKeyMissingError extends Error {
  constructor() {
    super("Linear API key is not configured.");
  }
}

export async function updateLinearIssueStatus(
  issueIdentifier: string,
  statusName: string,
  { apiKey, issueId, teamId, timeoutMs = DEFAULT_TIMEOUT_MS }: LinearRequestOptions,
): Promise<void> {
  if (!apiKey) throw new LinearApiKeyMissingError();

  if (teamId && issueId) {
    const states = getCachedWorkflowStates(teamId);
    const stateId = states && resolveWorkflowStateId(states, issueIdentifier, statusName);
    if (stateId !== undefined) {
      try {
        await mutateIssueStatus(apiKey, issueId, stateId, issueIdentifier, timeoutMs);
        return;
      } catch (error) {
        if (!isTransientLinearError(error)) workflowStatesByTeam.delete(teamId);
        throw error;
      }
    }
  }

  const target = await fetchIssueStatusTarget(apiKey, issueIdentifier, timeoutMs);
  if (teamId) cacheWorkflowStates(teamId, target.states);
  const stateId = resolveWorkflowStateId(target.states, issueIdentifier, statusName);
  if (stateId === undefined) throw new LinearStatusNotFoundError(issueIdentifier, statusName);

  await mutateIssueStatus(apiKey, target.issueId, stateId, issueIdentifier, timeoutMs);
}

function resolveWorkflowStateId(
  states: CachedWorkflowState[],
  issueIdentifier: string,
  statusName: string,
): string | undefined {
  const normalizedStatus = normalizeStatus(statusName);
  const matches = states.filter(({ name }) => normalizeStatus(name) === normalizedStatus);
  const exact = matches.filter(({ name }) => name === statusName);
  const candidates = exact.length > 0 ? exact : matches;
  const stateId = candidates[0]?.id;
  if (candidates.some(({ id }) => id !== stateId)) {
    throw new LinearStatusNotFoundError(issueIdentifier, statusName);
  }
  return stateId;
}

function cacheWorkflowStates(teamId: string, states: CachedWorkflowState[]): void {
  workflowStatesByTeam.set(teamId, {
    expiresAt: Date.now() + WORKFLOW_STATE_CACHE_TTL_MS,
    states,
  });
}

function getCachedWorkflowStates(teamId: string): CachedWorkflowState[] | undefined {
  const cached = workflowStatesByTeam.get(teamId);
  if (!cached) return undefined;
  if (cached.expiresAt > Date.now()) return cached.states;
  workflowStatesByTeam.delete(teamId);
  return undefined;
}

async function mutateIssueStatus(
  apiKey: string,
  issueId: string,
  stateId: string,
  issueIdentifier: string,
  timeoutMs: number,
): Promise<void> {
  const updated = await linearRequest<{
    issueUpdate?: { success?: boolean };
  }>(
    apiKey,
    ISSUE_STATUS_UPDATE_MUTATION,
    {
      id: issueId,
      stateId,
    },
    timeoutMs,
  );
  if (!updated.issueUpdate?.success) {
    throw new Error(`Linear rejected status update for ${issueIdentifier}.`);
  }
}

async function fetchIssueStatusTarget(
  apiKey: string,
  issueIdentifier: string,
  timeoutMs: number,
): Promise<{ issueId: string; states: Array<{ id: string; name: string }> }> {
  const target = await linearRequest<{
    issue?: {
      id: string;
      team?: { states?: { nodes?: Array<{ id: string; name: string }> } };
    };
  }>(apiKey, ISSUE_STATUS_TARGET_QUERY, { id: issueIdentifier }, timeoutMs);
  if (!target.issue) throw new Error(`Linear issue not found: ${issueIdentifier}`);
  return {
    issueId: target.issue.id,
    states: target.issue.team?.states?.nodes ?? [],
  };
}

function workflowStateTypeOrder(type: string): number {
  const index = WORKFLOW_STATE_TYPES.indexOf(type);
  return index === -1 ? WORKFLOW_STATE_TYPES.length : index;
}
