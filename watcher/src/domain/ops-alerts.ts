import type { TaskEvent } from "./task.ts";
import {
  conflictEvent,
  gitLabLaunchRecoveredEvent,
  gitLabObservationEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  observedIntent,
  parseGitLabReceipt,
  parseGitLabRequirement,
} from "./gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "./gitlab-task-state.ts";
import { codexQuotaPausedEvent, parseCodexQuotaPauseEvent } from "./codex-quota-pause.ts";

// Operational alerts derived only from the journal. Every alert has a stable key built from the
// journal rows it describes, so delivery can be made idempotent by recording the key once posted.
// No model or heuristic text generation is involved: the same journal always yields the same alerts.

export const opsAlertEvent = "ops_alert";
export const hostBootEvent = "host_boot";
export const verificationDispatchedEvent = "gitlab_verification_dispatched";
export const candidateRebasedEvent = "gitlab_candidate_rebased";

export type OpsAlertKind =
  | "host-restarted"
  | "integration-down"
  | "integration-recovered"
  | "launch-slot-recovered"
  | "verification-failed"
  | "verification-unusable"
  | "verification-not-concluding"
  | "candidate-rebased"
  | "candidate-rebase-refused"
  | "retry-budget-exhausted"
  | "stalled"
  | "merged"
  | "codex-quota-paused"
  | "boundary-check-failed";

export interface OpsAlert {
  key: string;
  kind: OpsAlertKind;
  taskId: string;
  /** Slack mrkdwn, Japanese, built from journal fields only. */
  text: string;
  /** Journal row the alert describes (absent for host and integration alerts). */
  sourceEventId?: number;
}

export interface OpsAlertTask {
  id: string;
  issueIdentifier: string;
  terminal: boolean;
}

export interface OpsAlertOptions {
  now: Date;
  /** A bound, unfinished task with no journal activity for this long is reported as stalled. */
  stallAfterMs: number;
  /** Consecutive verification dispatches without a verdict before reporting. */
  nonConcludingDispatchLimit: number;
  /** Web URL of a merge request of the given project, when that project's URL is known. */
  mergeRequestUrl?: (mrIid: number, projectId: number | undefined) => string | undefined;
}

const short = (sha: string) => sha.slice(0, 12);
const parse = (body: string | undefined): unknown => {
  try {
    return JSON.parse(body ?? "null");
  } catch {
    return null;
  }
};
const quote = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

function mrLabel(mrIid: number, projectId: number | undefined, options: OpsAlertOptions) {
  const url = options.mergeRequestUrl?.(mrIid, projectId);
  return url ? `<${url}|MR !${mrIid}>` : `MR !${mrIid}`;
}

function minutes(ms: number) {
  return Math.round(ms / 60_000);
}

export function deriveTaskOpsAlerts(
  task: OpsAlertTask,
  events: TaskEvent[],
  options: OpsAlertOptions,
): OpsAlert[] {
  const alerts: OpsAlert[] = [];
  const id = task.issueIdentifier;
  const add = (kind: OpsAlertKind, sourceEventId: number, text: string) =>
    alerts.push({
      kind,
      key: `${kind}:${task.id}:${sourceEventId}`,
      taskId: task.id,
      text,
      sourceEventId,
    });
  const ordered = [...events].sort((a, b) => a.id - b.id);

  let mrIid: number | undefined;
  let projectId: number | undefined;
  let nonConcluding: TaskEvent[] = [];
  // Dispatch retries every minute while a runner or rebase keeps failing; report each streak once.
  let unusableReported = false;
  let refusedReported = false;
  const passedHeads = new Set<string>();
  // End of the latest Codex quota pause: nothing can happen before it, so it is not a stall.
  let pausedUntil = Number.NEGATIVE_INFINITY;
  // One alert per pause; later rows of the same pause only extend it.
  const alertedPauses = new Set<string>();
  for (const event of ordered) {
    if (event.type === codexQuotaPausedEvent) {
      const pause = parseCodexQuotaPauseEvent(event);
      if (!pause) continue;
      pausedUntil = Math.max(pausedUntil, Date.parse(pause.resumeAt));
      const episode = `${pause.service}:${pause.pausedAt}`;
      if (alertedPauses.has(episode)) continue;
      alertedPauses.add(episode);
      const source =
        pause.resumeSource === "reset_time"
          ? "Codex が示したリセット時刻"
          : "リセット時刻が読めないための既定の待ち時間";
      add(
        "codex-quota-paused",
        event.id,
        `:double_vertical_bar: *Codex の利用上限に達したため、${pause.service} は新しい実行の開始を ${pause.resumeAt} まで止めています*（${id} の実行で検出、エラー種別 \`${pause.code}\`、再開時刻の根拠: ${source}）。上限中は実行が数秒で失敗するだけなので、それまで繰り返し起動しません。止めている間は起動枠の自動回収（同じ試行をやり直せる回数）を消費せず、再開は自動です（再開時の 1 回の起動は通常の再試行と同じく 1 回分を使います）。`,
      );
    } else if (event.type === gitLabRequirementEvent) {
      ({ mrIid, projectId } = parseGitLabRequirement(parse(event.body)));
    } else if (event.type === gitLabVerificationEvent) {
      nonConcluding = [];
      unusableReported = false;
      refusedReported = false;
      const receipt = parseGitLabReceipt(parse(event.body));
      mrIid = receipt.mrIid;
      projectId = receipt.projectId;
      if (receipt.verification === "passed") passedHeads.add(receipt.head);
      if (receipt.verification === "failed") {
        const attempt = receipt.attempt === undefined ? "" : `（試行 ${receipt.attempt}）`;
        const detail = receipt.failure
          ? `\n*期待:*\n${quote(receipt.failure.expected)}\n*実際:*\n${quote(receipt.failure.observed)}\n*再現:*\n${quote(receipt.failure.reproduce)}`
          : "";
        add(
          "verification-failed",
          event.id,
          `:x: *${id} 検証不合格*${attempt} — ${mrLabel(receipt.mrIid, receipt.projectId, options)} head \`${short(receipt.head)}\`（ポリシー ${receipt.policyVersion}）${detail}`,
        );
      }
    } else if (event.type === verificationDispatchedEvent) {
      const exitCode = (parse(event.body) as { exitCode?: unknown } | null)?.exitCode;
      if (exitCode === 0) continue;
      nonConcluding.push(event);
      if (exitCode === 2 && !unusableReported) {
        unusableReported = true;
        add(
          "verification-unusable",
          event.id,
          `:warning: *${id} 検証ジョブが判定を出せませんでした*（終了コード 2: 結果なし）。判定は記録されず、試行枠も消費していません。ランナー側の障害を疑ってください。判定が出るまで、この件は再通知しません。`,
        );
      }
      if (nonConcluding.length === options.nonConcludingDispatchLimit) {
        add(
          "verification-not-concluding",
          nonConcluding[0]!.id,
          `:hourglass: *${id} 検証が判定に至りません* — 判定なしの検証ジョブが ${nonConcluding.length} 回続いています（終了コード ${nonConcluding.map((e) => (parse(e.body) as { exitCode?: number }).exitCode).join(", ")}）。`,
        );
      }
    } else if (event.type === conflictEvent) {
      nonConcluding = [];
      refusedReported = false;
      unusableReported = false;
    } else if (event.type === candidateRebasedEvent) {
      const exitCode = (parse(event.body) as { exitCode?: unknown } | null)?.exitCode;
      if (exitCode === 0) {
        refusedReported = false;
        add(
          "candidate-rebased",
          event.id,
          `:arrows_counterclockwise: *${id} 候補を新しい main の上に再構成しました*。ベースが古い候補は検証せず、再構成した head を最初から検証します。`,
        );
      } else if (!refusedReported) {
        refusedReported = true;
        add(
          "candidate-rebase-refused",
          event.id,
          `:no_entry: *${id} 候補の再構成を拒否しました*（終了コード ${String(exitCode)}）。競合、範囲外の変更、想定外の履歴のいずれかです。自動では進まないため判断が必要です。解消するまで、この件は再通知しません。`,
        );
      }
    } else if (event.type === gitLabLaunchRecoveredEvent) {
      const body = parse(event.body) as {
        slot?: [number, number];
        holder?: { proof?: string; bootId?: string; detail?: string };
        bootId?: string;
      } | null;
      // Recoveries recorded before the holder field existed were always reboot-proved.
      const rebooted = body?.holder ? body.holder.proof === "rebooted" : Boolean(body?.bootId);
      const proof = rebooted
        ? `ホスト再起動（boot ${body?.holder?.bootId ?? body?.bootId ?? "?"}）`
        : body?.holder?.proof === "superseded"
          ? `保持していた実行の終了（${body.holder.detail ?? "詳細なし"}）`
          : `Symphony 停止の観測（${body?.holder?.detail ?? "詳細なし"}）`;
      add(
        "launch-slot-recovered",
        event.id,
        `:recycle: *${id} 起動枠 [${body?.slot?.join(",") ?? "?"}] を回収しました*。保持者が停止していた証明: ${proof}。`,
      );
    } else if (event.type === gitLabObservationEvent) {
      const observation = observedIntent(event);
      if (observation.state === "confirmed") {
        const link = mrIid === undefined ? "MR" : mrLabel(mrIid, projectId, options);
        add(
          "merged",
          event.id,
          passedHeads.has(observation.mergedHead)
            ? `:white_check_mark: *${id} main にマージされました* — ${link}、検証済み SHA \`${observation.mergedHead}\`（main \`${short(observation.targetHead)}\`）。`
            : `:rotating_light: *${id} のマージを観測しましたが、マージされた SHA \`${observation.mergedHead}\` に合格判定がありません* — ${link}。journal を確認してください。`,
        );
      }
    }
  }

  const state = deriveGitLabTaskState(ordered);
  if (state?.state === "implementation-budget-exhausted") {
    const last = ordered.findLast((event) => event.type === gitLabVerificationEvent)!;
    add(
      "retry-budget-exhausted",
      last.id,
      `:octagonal_sign: *${id} 自動リトライの上限に達しました*。最後の検証も不合格のため、これ以上の自動実装は行いません。チケットと検証結果を確認してください。`,
    );
  }

  const bound = ordered.some((event) => event.type === gitLabRequirementEvent);
  const finished =
    task.terminal ||
    state?.state === "merge-confirmed" ||
    state?.state === "implementation-budget-exhausted";
  const latest = ordered.at(-1);
  if (bound && !finished && latest) {
    const idle = options.now.getTime() - Math.max(Date.parse(latest.createdAt), pausedUntil);
    if (idle >= options.stallAfterMs) {
      add(
        "stalled",
        latest.id,
        `:zzz: *${id} が ${minutes(idle)} 分間進んでいません* — 最後の記録は \`${latest.type}\`（${latest.createdAt}）。状態: ${state?.state ?? "不明"}。`,
      );
    }
  }
  return alerts;
}

export interface HostBoot {
  bootId: string;
  bootStartedAt: string;
}

/** Reports a host restart once per boot, with the window in which nothing was recorded. */
export function deriveHostRestartAlert(
  serviceTaskId: string,
  current: HostBoot,
  previous: HostBoot | undefined,
  lastJournalWriteAt: string | undefined,
): OpsAlert | undefined {
  if (!previous || previous.bootId === current.bootId) return undefined;
  const gap = lastJournalWriteAt
    ? `最後の journal 書き込み ${lastJournalWriteAt} から ${current.bootStartedAt} の起動まで、記録が途絶えていました。`
    : "";
  return {
    kind: "host-restarted",
    key: `host-restarted:${serviceTaskId}:${current.bootId}`,
    taskId: serviceTaskId,
    text: `:electric_plug: *ホストの再起動を検出しました*（boot ${current.bootId}、起動 ${current.bootStartedAt}）。${gap}中断していた実行の起動枠は、保持者の停止が証明できる場合に限り回収されます。`,
  };
}

/** Journal row (on the service task) recording an integration going down or recovering. */
export const integrationHealthEvent = "integration_health";

/**
 * One transition of an integration's health. `since` is the start of the outage in both states,
 * so a recovery names the outage it ends; `at` is when the transition was observed; `failures`
 * is the consecutive failure count that made it down (0 for a recovery).
 */
export interface IntegrationHealthChange {
  name: string;
  state: "down" | "up";
  since: string;
  at: string;
  failures: number;
}

function parseIntegrationHealthChange(
  event: Pick<TaskEvent, "body">,
): IntegrationHealthChange | undefined {
  const body = parse(event.body) as Partial<IntegrationHealthChange> | null;
  if (
    !body ||
    typeof body.name !== "string" ||
    (body.state !== "down" && body.state !== "up") ||
    typeof body.since !== "string" ||
    Number.isNaN(Date.parse(body.since)) ||
    typeof body.at !== "string" ||
    Number.isNaN(Date.parse(body.at)) ||
    typeof body.failures !== "number"
  )
    return undefined;
  return {
    name: body.name,
    state: body.state,
    since: body.since,
    at: body.at,
    failures: body.failures,
  };
}

/** Start of each outage still open in the journal (latest transition per name is "down"). */
export function openOutages(events: Array<Pick<TaskEvent, "body">>): Map<string, string> {
  const open = new Map<string, string>();
  for (const event of events) {
    const change = parseIntegrationHealthChange(event);
    if (!change) continue;
    if (change.state === "down") open.set(change.name, change.since);
    else open.delete(change.name);
  }
  return open;
}

/**
 * Tracks consecutive failures of a periodic integration cycle (GitLab reconciliation, Linear
 * mirror). Returns a change on the transition to down after `threshold` failures, and on
 * recovery; nothing while the state stays the same. `restored` holds the outages still open in
 * the journal, so a restart during an outage neither forgets it nor reports it down again.
 * Failures below the threshold are kept in memory only: losing them only delays a down report.
 */
export function createIntegrationHealth(
  threshold: number,
  restored: ReadonlyMap<string, string> = new Map(),
) {
  const state = new Map<string, { failures: number; downSince?: string }>(
    [...restored].map(([name, downSince]) => [name, { failures: 0, downSince }]),
  );
  return (name: string, ok: boolean, now: Date): IntegrationHealthChange | undefined => {
    const current = state.get(name) ?? { failures: 0 };
    if (ok) {
      state.set(name, { failures: 0 });
      if (!current.downSince) return undefined;
      return {
        name,
        state: "up",
        since: current.downSince,
        at: now.toISOString(),
        failures: 0,
      };
    }
    const failures = current.failures + 1;
    if (current.downSince || failures < threshold) {
      state.set(name, { ...current, failures });
      return undefined;
    }
    const since = now.toISOString();
    state.set(name, { failures, downSince: since });
    return { name, state: "down", since, at: since, failures };
  };
}

/** The alert for one journalled integration transition; keys are those used before journalling. */
export function integrationHealthAlert(
  serviceTaskId: string,
  change: IntegrationHealthChange,
): OpsAlert {
  return change.state === "up"
    ? {
        kind: "integration-recovered",
        key: `integration-recovered:${serviceTaskId}:${change.name}:${change.since}`,
        taskId: serviceTaskId,
        text: `:large_green_circle: *${change.name} への接続が回復しました*（${change.since} から停止）。`,
      }
    : {
        kind: "integration-down",
        key: `integration-down:${serviceTaskId}:${change.name}:${change.since}`,
        taskId: serviceTaskId,
        text: `:red_circle: *${change.name} への接続に ${change.failures} 回連続で失敗しています*。該当する処理は回復まで進みません（journal と枠の状態は保持されます）。`,
      };
}

export interface PendingIntegrationAlerts {
  /** Alerts to post now, oldest first; grouped by integration name. */
  byName: Map<string, OpsAlert[]>;
  /** Alerts given up because they could not be posted within `maxAgeMs`. */
  expired: OpsAlert[];
  /**
   * Highest row id such that this row and every earlier one given will never yield an alert
   * again: malformed, or older than `maxAgeMs` and posted, superseded or (now) expired. The
   * caller passes only later rows next time, so the work per cycle does not grow with the
   * journal's lifetime. 0 when the first row is still live.
   */
  retiredThroughId: number;
}

/**
 * Integration alerts from the journalled transitions that Slack has not accepted yet (`posted`
 * says whether an ops_alert with the key exists). An alert older than `maxAgeMs` (by the time the
 * transition was observed) is given up, so a long Slack outage does not flood the channel with
 * stale reports later. A down alert whose recovery was already posted is dropped silently: the
 * recovery names the outage, and a late "down" after "recovered" would mislead.
 */
export function derivePendingIntegrationAlerts(
  serviceTaskId: string,
  events: Array<Pick<TaskEvent, "id" | "body">>,
  options: { now: Date; maxAgeMs: number; posted: (key: string) => boolean },
): PendingIntegrationAlerts {
  const byName = new Map<string, OpsAlert[]>();
  const expired: OpsAlert[] = [];
  let retiredThroughId = 0;
  let contiguous = true;
  const settle = (id: number, retired: boolean) => {
    if (retired && contiguous) retiredThroughId = id;
    else contiguous = false;
  };
  for (const event of events) {
    const change = parseIntegrationHealthChange(event);
    if (!change) {
      settle(event.id, true);
      continue;
    }
    const old = options.now.getTime() - Date.parse(change.at) > options.maxAgeMs;
    // An old row is posted, superseded, or expired (reported below) for good: retire it.
    settle(event.id, old);
    const alert = integrationHealthAlert(serviceTaskId, change);
    if (
      options.posted(alert.key) ||
      (change.state === "down" &&
        options.posted(integrationHealthAlert(serviceTaskId, { ...change, state: "up" }).key))
    )
      continue;
    if (old) {
      expired.push(alert);
      continue;
    }
    byName.set(change.name, [...(byName.get(change.name) ?? []), alert]);
  }
  return { byName, expired, retiredThroughId };
}

export interface BoundaryGateState {
  ok: boolean;
  at: string;
  codexVersion?: string;
  steps?: Array<{ name: string; ok: boolean; exit: number | null; expectExit: number }>;
}

/**
 * Reports a failed trust-boundary gate run (scripts/codex-boundary/gate.mjs), once per run.
 * A failed gate means candidate code must not run: Symphony refuses to start until it passes.
 */
export function deriveBoundaryGateAlert(
  serviceTaskId: string,
  state: BoundaryGateState | undefined,
): OpsAlert | undefined {
  if (!state || state.ok !== false || typeof state.at !== "string") return undefined;
  const failed = Array.isArray(state.steps)
    ? state.steps.find((step) => step && typeof step === "object" && !step.ok)
    : undefined;
  const step = failed
    ? `失敗した段階: \`${failed.name}\`（終了コード ${String(failed.exit)}、期待 ${failed.expectExit}）。`
    : "どの段階も完了していません。";
  return {
    kind: "boundary-check-failed",
    key: `boundary-check-failed:${serviceTaskId}:${state.at}`,
    taskId: serviceTaskId,
    text: `:rotating_light: *信頼境界の検査が不合格です*（${state.at}、${state.codexVersion ?? "Codex のバージョン不明"}）。${step}合格するまで Symphony は起動しません。Codex の更新か Symphony の設定変更を確認してください。`,
  };
}
