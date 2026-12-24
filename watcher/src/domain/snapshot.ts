export interface SnapshotRow {
  issue_identifier?: string;
  issueIdentifier?: string;
  issue_url?: string;
  state?: string;
  error?: string;
  workspace_path?: string;
  started_at?: string;
  blocked_at?: string;
  last_event?: string;
  last_message?: string;
  last_event_at?: string;
  attempt?: number;
  due_at?: string;
}

export interface Snapshot {
  running: SnapshotRow[];
  retrying: SnapshotRow[];
  blocked: SnapshotRow[];
  /** Symphony: dispatch paused on an exhausted Codex account quota (domain/codex-quota-pause.ts). */
  codex_quota_pause?: unknown;
}

export type SnapshotsByService = Record<string, Snapshot | undefined>;
