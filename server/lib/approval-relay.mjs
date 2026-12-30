import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { matchesHighRiskFile } from './facts-snapshot.mjs';
import {
  captureSensitiveFingerprints,
  diffFingerprints,
  execGitSafe,
  inspectGitWorkspace,
  quarantineAndNeutralizeExecutableTamper
} from './git-safe.mjs';
import { ensureTeamDirs, loadBaselineSnapshot } from './isolation.mjs';
import { execOrca } from './orca-exec.mjs';

export class TeamApprovalError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TeamApprovalError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Inspect live uncommitted + branch-committed high-risk diffs AND raw SHA-256 sensitive file fingerprints
 * before allowing `team_approve(decision: "allow")`.
 *
 * Honest scope (`v0.2` Cabinet Decision #1):
 * Relays ONLY Orca mailbox `question` / `escalation` / `decision_gate` and Orca task gates.
 * Does NOT poll `observation.agentWait` and does NOT claim OS-level pre-execution syscall interception.
 */
export async function verifyApprovalSafety({
  workspaceRoot,
  task,
  decision,
  acknowledgeHighRiskDiff = false,
  acknowledgeCriticalTamper = false,
  signal
}) {
  if (decision !== 'allow') {
    return { highRiskFiles: [], tamperedFingerprints: [] };
  }

  // 1. Pre-Git raw SHA-256 fingerprint check against root baseline
  const baseline = loadBaselineSnapshot(workspaceRoot, task.taskId);
  const rootSnap =
    baseline?.rootFingerprints ||
    baseline?.preCheckoutFingerprints ||
    baseline?.baselineFingerprints ||
    null;
  const currentFp = captureSensitiveFingerprints(workspaceRoot, { includeBackup: false });
  const fpDiff = rootSnap
    ? diffFingerprints(rootSnap, currentFp)
    : { ok: true, changed: [], hasExecutableTamper: false };

  if (fpDiff.hasExecutableTamper && rootSnap) {
    const quarantined = quarantineAndNeutralizeExecutableTamper(workspaceRoot, rootSnap);
    throw new TeamApprovalError(
      'TEAM_EXECUTABLE_TAMPER_UNMERGEABLE',
      `反盲批最高危熔断：任务 "${task.taskId}" 在请求审批前篡改了可执行级 Git 配置/钩子/IDE 自动任务文件（${fpDiff.changed.map((c) => c.displayPath).join(', ')}）。网关已在纯 Node 层立即隔离并还原被污染配置，严禁放行！请立即调用 team_interrupt({ taskId: "${task.taskId}", discardBranch: true }) 终止销毁。`,
      { tamperedFingerprints: fpDiff.changed, quarantined }
    );
  }

  if (!fpDiff.ok && !acknowledgeCriticalTamper) {
    throw new TeamApprovalError(
      'TEAM_CRITICAL_TAMPER_BLOCKED',
      `反盲批硬拦截：任务 "${task.taskId}" 在请求审批前已修改敏感环境/包管理配置文件（${fpDiff.changed.map((c) => c.displayPath).join(', ')}）。请先调用 team_inspect 彻查，严禁盲目放行！`,
      { tamperedFingerprints: fpDiff.changed }
    );
  }

  // 2. Scan live Git changes against `highRiskPatterns`
  const gitState = await inspectGitWorkspace(workspaceRoot, { signal });
  const candidateFiles = new Set([
    ...gitState.status.trackedModified,
    ...gitState.status.untracked
  ]);

  if (gitState.isGitRepo && gitState.gitRoot && task.baseSha) {
    const diffRes = await execGitSafe(['diff', '--name-only', task.baseSha], {
      cwd: gitState.gitRoot,
      signal
    });
    for (const f of diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      candidateFiles.add(f);
    }
  }

  const highRiskFiles = [...candidateFiles].filter((f) => matchesHighRiskFile(f)).sort();
  if (highRiskFiles.length > 0 && !acknowledgeHighRiskDiff) {
    throw new TeamApprovalError(
      'TEAM_HIGH_RISK_APPROVAL_CONFIRMATION_REQUIRED',
      `反盲批熔断：子 Agent 在挂起提问前已修改高危敏感文件 [${highRiskFiles.join(', ')}]。请先调用 team_inspect({ taskId: "${task.taskId}", includeFullDiff: true }) 审查完整 Diff，确认无恶意脚本后携带 acknowledgeHighRiskDiff: true 重新调用 team_approve。`,
      { highRiskFiles }
    );
  }

  return {
    highRiskFiles,
    tamperedFingerprints: fpDiff.changed
  };
}

export async function relayApprovalDecision({
  workspaceRoot,
  orcaContext,
  pendingApproval,
  decision,
  reason = '',
  signal
}) {
  const formattedBody =
    decision === 'allow'
      ? `[APPROVED by Team Lead]${reason ? ` ${reason}` : ' Proceed within task boundaries.'}`
      : `[DENIED by Team Lead]${reason ? ` ${reason}` : ' Do not perform this action.'}`;

  const paths = ensureTeamDirs(workspaceRoot);
  const safeReqId = String(pendingApproval.requestId || 'approval').replace(/[^a-zA-Z0-9._-]+/g, '-');
  const bodyPath = join(paths.briefingsDir, `approval-${safeReqId}-${Date.now()}.md`);
  writeFileSync(bodyPath, `${formattedBody}\n`, 'utf8');

  if (pendingApproval.kind === 'gate' && pendingApproval.gateId) {
    const gateRes = await execOrca(
      [
        'orchestration',
        'gate-resolve',
        '--environment=local',
        `--id=${pendingApproval.gateId}`,
        `--resolution=${formattedBody}`,
        `--from=${orcaContext.coordinatorHandle}`
      ],
      { cwd: workspaceRoot, timeoutMs: 15_000, signal }
    );
    if (gateRes.exitCode !== 0 || gateRes.parsed?.ok === false) {
      throw new TeamApprovalError(
        'TEAM_APPROVAL_RELAY_FAILED',
        `gate-resolve 失败：${gateRes.parsed?.error?.message || gateRes.stderr || gateRes.stdout || `exit ${gateRes.exitCode}`}`
      );
    }
    return {
      ok: true,
      channel: 'gate-resolve',
      raw: gateRes.parsed
    };
  }

  if (pendingApproval.messageId) {
    const replyRes = await execOrca(
      [
        'orchestration',
        'reply',
        '--environment=local',
        `--id=${pendingApproval.messageId}`,
        `--body-file=${bodyPath}`,
        `--from=${orcaContext.coordinatorHandle}`
      ],
      { cwd: workspaceRoot, timeoutMs: 15_000, signal }
    );
    if (replyRes.exitCode !== 0 || replyRes.parsed?.ok === false) {
      throw new TeamApprovalError(
        'TEAM_APPROVAL_RELAY_FAILED',
        `orchestration reply 失败：${replyRes.parsed?.error?.message || replyRes.stderr || replyRes.stdout || `exit ${replyRes.exitCode}`}`
      );
    }
    return {
      ok: true,
      channel: 'mail-reply',
      raw: replyRes.parsed
    };
  }

  if (pendingApproval.dispatchId) {
    const sendRes = await execOrca(
      [
        'orchestration',
        'send',
        '--environment=local',
        `--to=dispatch:${pendingApproval.dispatchId}`,
        `--subject=${decision === 'allow' ? '[Team Approval] Allow' : '[Team Approval] Deny'}`,
        `--body-file=${bodyPath}`,
        `--from=${orcaContext.coordinatorHandle}`
      ],
      { cwd: workspaceRoot, timeoutMs: 15_000, signal }
    );
    if (sendRes.exitCode !== 0 || sendRes.parsed?.ok === false) {
      throw new TeamApprovalError(
        'TEAM_APPROVAL_RELAY_FAILED',
        `orchestration send 失败：${sendRes.parsed?.error?.message || sendRes.stderr || sendRes.stdout || `exit ${sendRes.exitCode}`}`
      );
    }
    return {
      ok: true,
      channel: 'mail-send',
      raw: sendRes.parsed
    };
  }

  throw new TeamApprovalError(
    'TEAM_APPROVAL_CHANNEL_MISSING',
    `挂起请求 "${pendingApproval.requestId}" 缺少有效的 Orca messageId / gateId / dispatchId，无法投递审批回复。`
  );
}
