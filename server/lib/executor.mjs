import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  relayApprovalDecision,
  TeamApprovalError,
  verifyApprovalSafety
} from './approval-relay.mjs';
import { execGitSafe, findGitLayoutSync, inspectGitWorkspace } from './git-safe.mjs';
import {
  clearWorkspaceLease,
  ensureTeamDirs,
  getTeamPaths,
  mergeOrDiscardTaskBranch,
  prepareWorkspaceAndAcquireLease,
  reacquireLeaseForSteer,
  readWorkspaceLease,
  TeamIsolationError
} from './isolation.mjs';
import {
  ensureTeamCoordinator,
  execOrca,
  releaseTeamWorker,
  sendFollowUpTeamWorker,
  spawnTeamWorker,
  stopAndReleaseTeamWorker
} from './orca-exec.mjs';
import { loadTeamRolesConfig, probeCliEnvironment } from './probe.mjs';
import {
  appendTeamEvent,
  listOrphanTeamBranches,
  loadOrRebuildTeamState,
  reconcileWorkspace
} from './reconciler.mjs';
import {
  buildBoardRoutingSummary,
  resolveRoleRoute,
  TeamRoutingError
} from './router.mjs';

export class TeamExecutionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TeamExecutionError';
    this.code = code;
    this.details = details;
  }
}

export function resolveWorkspaceRoot(args = {}) {
  const raw = args.workspaceRoot || args.workspacePath || process.cwd();
  const abs = resolve(raw);
  const layout = findGitLayoutSync(abs);
  return layout.isGitRepo && layout.gitRoot ? layout.gitRoot : abs;
}

function clampWaitSeconds(rawWait) {
  const cfg = loadTeamRolesConfig();
  const maxW = cfg.maxWaitSeconds ?? 55;
  const defW = cfg.defaultWaitSeconds ?? 20;
  if (rawWait === undefined || rawWait === null) return defW;
  const n = Number(rawWait);
  if (!Number.isFinite(n)) return defW;
  return Math.max(0, Math.min(maxW, Math.floor(n)));
}

function makeTaskId(type) {
  const now = new Date();
  const ymd = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('');
  const rand = randomBytes(3).toString('hex');
  const safeType = String(type || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  return `${safeType}-${ymd}-${rand}`;
}

export function buildWorkerBriefing({
  taskId,
  attempt,
  title,
  taskSpec,
  files = [],
  route,
  branch,
  baseBranch,
  baseSha,
  targetTask = null,
  reportFilePath,
  steerContext = null
}) {
  const lines = [
    `# [Orca Team 任务简报] ${title}`,
    `- 任务 ID: \`${taskId}\` (Attempt #${attempt})`,
    `- 工程角色: ${route.roleTitle} (\`${route.roleId}\`, mode=\`${route.mode}\`)`,
    `- 执行引擎: \`${route.cli}\` (model=\`${route.model || 'cli-default'}\`, family=\`${route.actualProviderFamily}\`)`
  ];

  if (route.mode === 'readonly') {
    lines.push(
      '',
      '## 【硬性只读边界纪律（必须遵守）】',
      `1. 你当前担任**严格只读**角色（\`${route.roleId}\`）。除将你的完整报告写入 \`${reportFilePath}\` 之外，**严禁修改、创建或删除工作区中的任何文件**，严禁执行 \`git commit\` / \`git checkout\` / \`git reset\`。`,
      '2. 若违规修改工作树，网关将立即标记 `READONLY_ROLE_DIRTIED_TREE` 风险并强制还原所有改动。'
    );
    if (targetTask) {
      lines.push(
        `3. 本次审查目标写任务: \`${targetTask.taskId}\`（分支: \`${targetTask.branch || 'N/A'}\`，基线: \`${targetTask.baseSha || 'N/A'}\`，最新提交: \`${targetTask.headSha || 'HEAD'}\`）。`,
        `   请直接运行 \`git -c core.hooksPath= -c core.fsmonitor=false diff ${targetTask.baseSha}..${targetTask.headSha || targetTask.branch}\` 独立核查真实代码变更，切勿轻信前序自述。`
      );
    }
  } else {
    lines.push(
      '',
      '## 【受控写分支与安全纪律（必须遵守）】',
      `1. 网关已为你独占检出任务分支 \`${branch}\`（基线 \`${baseBranch}@${baseSha?.slice(0, 8) || 'HEAD'}\`，零拷贝复用当前目录依赖）。`,
      '2. 请仅在当前分支内完成代码编写与测试验证；**严禁执行 `git checkout` 切换分支**，严禁修改 `.git/config`、`.git/hooks/**` 或遗留 `.tmp`/`.bak`/`.log` 调试垃圾文件。',
      '3. 若遇到架构歧义或需高危变更授权，请通过 Orca Orchestration 邮箱发出 `question` / `escalation` 请求主控裁决。'
    );
  }

  if (Array.isArray(files) && files.length > 0) {
    lines.push('', '## 重点关联文件路径', ...files.map((f) => `- \`${f}\``));
  }

  if (steerContext) {
    lines.push(
      '',
      `## 前序回合客观状态（Attempt #${attempt - 1} -> 冷启动续接 Attempt #${attempt}）`,
      `- 前序已改动文件: ${steerContext.changedFiles?.length ? steerContext.changedFiles.map((f) => `\`${f}\``).join(', ') : '(无)'}`,
      steerContext.diffStat ? `\`\`\`text\n${steerContext.diffStat}\n\`\`\`` : '',
      steerContext.previousExcerpt ? `- 前序报告摘要: ${steerContext.previousExcerpt}` : '',
      '',
      '## 本轮追加返工/指导指令 (`team_steer`)',
      steerContext.instruction
    );
  } else {
    lines.push('', '## 任务目标与具体要求', taskSpec);
  }

  lines.push(
    '',
    '## 无损交付规范',
    `完成工作后，请务必将完整结构化报告（含核心变更/审查发现、验证命令与结果、残余风险）直接写入文件：\`${reportFilePath}\`，然后正常结束回合。`
  );

  return lines.filter((l) => l !== null && l !== undefined).join('\n');
}

async function launchPreparedTask({
  workspaceRoot,
  state,
  taskDraft,
  attempt = 1,
  steerContext = null,
  continueFromTask = null,
  allowSessionReuse = true,
  signal
}) {
  const probe = await probeCliEnvironment({ workspaceRoot, signal });
  const targetTask =
    taskDraft.targetTaskId && state.tasks?.[taskDraft.targetTaskId]
      ? state.tasks[taskDraft.targetTaskId]
      : null;
  const reuseTask =
    taskDraft.reuseBranchOfTaskId && state.tasks?.[taskDraft.reuseBranchOfTaskId]
      ? state.tasks[taskDraft.reuseBranchOfTaskId]
      : null;

  if (taskDraft.type === 'review' && taskDraft.targetTaskId && !targetTask) {
    throw new TeamExecutionError(
      'TEAM_TARGET_TASK_NOT_FOUND',
      `审查目标任务 "${taskDraft.targetTaskId}" 不存在。`
    );
  }
  if (taskDraft.reuseBranchOfTaskId && !reuseTask) {
    throw new TeamExecutionError(
      'TEAM_REUSE_TASK_NOT_FOUND',
      `拟复用分支的目标任务 "${taskDraft.reuseBranchOfTaskId}" 不存在。`
    );
  }

  const route = resolveRoleRoute({
    type: taskDraft.type,
    hard: Boolean(taskDraft.hard),
    targetTask,
    state,
    probe,
    workspaceRoot
  });

  // Acquire Main-Worktree Exclusive Lease + Pre-Git SHA-256 baseline + checkout
  let iso;
  if (attempt > 1) {
    const existingTask = state.tasks[taskDraft.taskId];
    const reacquired = await reacquireLeaseForSteer({
      workspaceRoot,
      task: existingTask,
      nextAttempt: attempt,
      signal
    });
    iso = {
      baseBranch: existingTask.baseBranch,
      baseSha: existingTask.baseSha,
      branch: existingTask.branch,
      checkedOutBranch: reacquired.checkedOutBranch,
      checkedOutSha: reacquired.checkedOutSha,
      reusedExistingBranch: Boolean(existingTask.reusedExistingBranch)
    };
  } else {
    iso = await prepareWorkspaceAndAcquireLease({
      workspaceRoot,
      taskId: taskDraft.taskId,
      attempt: 1,
      roleId: route.roleId,
      mode: route.mode,
      targetTask,
      reuseTask,
      signal
    });
  }

  // Provision Orca Coordinator + Run; release lease cleanly if Orca fails to spawn!
  let orcaContext;
  const paths = ensureTeamDirs(workspaceRoot);
  const reportFilePath = join(paths.reportsDir, `${taskDraft.taskId}-a${attempt}.md`);

  try {
    const priorOrcaRunId = state.orca?.orcaRunId ?? null;
    orcaContext = await ensureTeamCoordinator(workspaceRoot, {
      existingOrca: state.orca,
      signal
    });
    state = appendTeamEvent(workspaceRoot, {
      type: 'orca_context_bound',
      payload: orcaContext
    }).state;

    if (attempt === 1) {
      state = appendTeamEvent(workspaceRoot, {
        type: 'task_created',
        taskId: taskDraft.taskId,
        payload: {
          taskId: taskDraft.taskId,
          rootBaselineTaskId: iso.rootBaselineTaskId || taskDraft.taskId,
          status: 'PENDING',
          title: taskDraft.title,
          task: taskDraft.task,
          type: taskDraft.type,
          hard: Boolean(taskDraft.hard),
          files: taskDraft.files || [],
          targetTaskId: taskDraft.targetTaskId || null,
          reuseBranchOfTaskId: taskDraft.reuseBranchOfTaskId || null,
          continueTaskId: taskDraft.continueTaskId || null,
          idempotencyKey: taskDraft.idempotencyKey || null,
          role: route.roleId,
          mode: route.mode,
          baseBranch: iso.baseBranch,
          baseSha: iso.baseSha,
          branch: iso.branch,
          reusedExistingBranch: iso.reusedExistingBranch,
          createdAt: new Date().toISOString()
        }
      }).state;
    }

    const briefingText = buildWorkerBriefing({
      taskId: taskDraft.taskId,
      attempt,
      title: taskDraft.title,
      taskSpec: taskDraft.task,
      files: taskDraft.files || [],
      route,
      branch: iso.branch,
      baseBranch: iso.baseBranch,
      baseSha: iso.baseSha,
      targetTask,
      reportFilePath,
      steerContext
    });

    const briefingFilePath = join(paths.briefingsDir, `${taskDraft.taskId}-a${attempt}.md`);
    writeFileSync(briefingFilePath, `${briefingText}\n`, 'utf8');

    const routeSessionKey = `${route.cli}|${route.model || ''}|${route.effort || ''}`;
    const reuseEligible = Boolean(
      allowSessionReuse &&
        taskDraft.type !== 'review' &&
        continueFromTask?.orcaDispatchId &&
        continueFromTask.sessionReusable === true &&
        !continueFromTask.hasUnmergeableExecutableTamper &&
        !(continueFromTask.risk || []).includes('CRITICAL_GIT_OR_ENV_TAMPERED') &&
        continueFromTask.sessionKey === routeSessionKey &&
        priorOrcaRunId &&
        orcaContext.orcaRunId === priorOrcaRunId
    );

    const taskTitle = `[Team ${route.roleId}] ${taskDraft.title} (${taskDraft.taskId} a${attempt})`;
    let dispatchRes = null;
    let sessionMode = 'fresh';
    let followUpOfDispatchId = null;

    if (reuseEligible) {
      const followUpRes = await sendFollowUpTeamWorker({
        orcaContext,
        targetDispatchId: continueFromTask.orcaDispatchId,
        subject: taskTitle,
        briefingFilePath,
        cwd: workspaceRoot,
        signal
      });
      if (followUpRes.ok) {
        dispatchRes = followUpRes;
        sessionMode = followUpRes.reuseOutcome || 'follow_up';
        followUpOfDispatchId = followUpRes.followUpOfDispatchId || continueFromTask.orcaDispatchId;
      } else {
        sessionMode = 'cold-start-fallback';
      }
    }

    if (!dispatchRes) {
      const spawnRes = await spawnTeamWorker({
        orcaContext,
        taskTitle,
        briefingText,
        briefingFilePath,
        cli: route.cli,
        model: route.requestedModelFlag,
        effort: route.effort,
        passModelFlag: route.passModelFlag,
        passEffortFlag: route.passEffortFlag,
        cwd: workspaceRoot,
        signal
      });

      if (!spawnRes.ok) {
        throw new TeamExecutionError(
          'TEAM_ORCA_WORKER_START_FAILED',
          `拉起 Orca Worker (${route.cli}) 失败：${spawnRes.error}`
        );
      }
      dispatchRes = spawnRes;
    }

    const startedAt = new Date().toISOString();
    const attemptRecord = {
      attempt,
      cli: route.cli,
      model: route.model,
      effort: route.effort,
      actualProviderFamily: route.actualProviderFamily,
      familyConfidence: route.familyConfidence,
      degradedFrom: route.degradedFrom,
      orcaDispatchId: dispatchRes.dispatchId,
      orcaTaskId: dispatchRes.orcaTaskId,
      sessionMode,
      followUpOfDispatchId,
      reportFilePath,
      briefingFilePath,
      startedAt
    };

    state = appendTeamEvent(workspaceRoot, {
      type: attempt > 1 ? 'task_steered' : 'task_started',
      taskId: taskDraft.taskId,
      payload: {
        attempt,
        role: route.roleId,
        mode: route.mode,
        cli: route.cli,
        model: route.model,
        effort: route.effort,
        actualProviderFamily: route.actualProviderFamily,
        familyConfidence: route.familyConfidence,
        degradedFrom: route.degradedFrom,
        crossFamilyVerifiedAgainst: route.crossFamilyVerifiedAgainst,
        orcaDispatchId: dispatchRes.dispatchId,
        orcaTaskId: dispatchRes.orcaTaskId,
        sessionKey: routeSessionKey,
        sessionMode,
        followUpOfDispatchId,
        startedAt,
        agentWait: null,
        reportFilePath,
        briefingFilePath,
        attemptRecord
      }
    }).state;

    return { state, sessionMode };
  } catch (err) {
    // Roll back branch checkout to `baseBranch` and release lease on startup failure
    if (iso?.baseBranch && iso.baseBranch !== 'HEAD') {
      await execGitSafe(['checkout', iso.baseBranch], { cwd: workspaceRoot, signal });
      if (attempt === 1 && iso.branch && !iso.reusedExistingBranch) {
        await execGitSafe(['branch', '-D', iso.branch], { cwd: workspaceRoot, signal });
      }
    }
    clearWorkspaceLease(workspaceRoot, taskDraft.taskId);
    throw err;
  }
}

function hasQueuedTasks(state) {
  return (state?.taskOrder || []).some((id) => state?.tasks?.[id]?.status === 'QUEUED');
}

async function promoteNextQueuedTaskIfIdle(workspaceRoot, signal) {
  if (readWorkspaceLease(workspaceRoot)) return loadOrRebuildTeamState(workspaceRoot);
  const state = loadOrRebuildTeamState(workspaceRoot);
  const nextQueuedId = (state.taskOrder || []).find((id) => state.tasks?.[id]?.status === 'QUEUED');
  if (!nextQueuedId) return state;

  const queuedTask = state.tasks[nextQueuedId];
  const launched = await launchPreparedTask({
    workspaceRoot,
    state,
    taskDraft: queuedTask,
    attempt: 1,
    allowSessionReuse: false,
    signal
  });
  return launched.state;
}

export function buildPollingHint(workspaceRoot, task, state) {
  if (!task) return null;
  if (task.status === 'AWAITING_APPROVAL') {
    return {
      action: 'handle_now',
      nextCheckAfterSeconds: 0,
      reason: 'awaiting_approval',
      recommendedTool: 'team_approve',
      recommendedArgs: {
        workspaceRoot,
        taskId: task.taskId,
        requestId: task.pendingApproval?.requestId || null
      }
    };
  }
  if (!['PENDING', 'RUNNING'].includes(task.status)) {
    return null;
  }
  if (task.agentWait) {
    return {
      action: 'handle_now',
      nextCheckAfterSeconds: 0,
      reason: 'agent_waiting_on_human',
      recommendedTool: 'team_inspect',
      recommendedArgs: {
        workspaceRoot,
        taskId: task.taskId,
        includeTerminalTail: true
      }
    };
  }

  const startedAtStr =
    task.startedAt ||
    (Array.isArray(task.attempts) && task.attempts.length > 0
      ? task.attempts[task.attempts.length - 1]?.startedAt
      : null) ||
    task.createdAt;
  const startedMs = startedAtStr ? Date.parse(startedAtStr) : Date.now();
  const elapsedSec = Number.isFinite(startedMs)
    ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
    : 0;

  let nextCheckAfterSeconds;
  if (hasQueuedTasks(state)) {
    nextCheckAfterSeconds = elapsedSec < 45 ? 45 : 60;
  } else if (task.hard || ['architecture', 'review'].includes(task.type)) {
    nextCheckAfterSeconds = elapsedSec < 60 ? 60 : elapsedSec < 180 ? 120 : 180;
  } else {
    nextCheckAfterSeconds = elapsedSec < 45 ? 45 : elapsedSec < 135 ? 90 : 150;
  }

  return {
    action: 'schedule_check',
    nextCheckAfterSeconds,
    elapsedSeconds: elapsedSec,
    recommendedTool: 'team_board',
    recommendedArgs: {
      workspaceRoot,
      taskId: task.taskId,
      waitSeconds: 0
    }
  };
}

async function waitForTasksProgress(
  workspaceRoot,
  { targetTaskIds, waitSeconds, includeOrphanBranches = false, signal }
) {
  let reconciled = await reconcileWorkspace(workspaceRoot, {
    waitMs: 0,
    includeOrphanBranches,
    signal
  });
  if (!reconciled.lease && hasQueuedTasks(reconciled.state)) {
    await promoteNextQueuedTaskIfIdle(workspaceRoot, signal);
    reconciled = await reconcileWorkspace(workspaceRoot, {
      waitMs: 0,
      includeOrphanBranches,
      signal
    });
  }

  const isSettledOrActionable = (st) =>
    targetTaskIds.every((id) => {
      const t = st.tasks?.[id];
      return (
        t &&
        ['REPORTED', 'AWAITING_APPROVAL', 'MERGED', 'DISCARDED', 'ABORTED', 'ORPHANED'].includes(
          t.status
        )
      );
    });

  if (waitSeconds <= 0 || isSettledOrActionable(reconciled.state)) {
    return reconciled;
  }

  const deadline = Date.now() + waitSeconds * 1000;
  const statusSignature = (st) =>
    targetTaskIds.map((id) => `${id}:${st.tasks?.[id]?.status || 'missing'}`).join('|');

  while (Date.now() < deadline && !isSettledOrActionable(reconciled.state)) {
    if (signal?.aborted) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs < 200) break;

    const beforeSig = statusSignature(reconciled.state);
    reconciled = await reconcileWorkspace(workspaceRoot, {
      waitMs: remainingMs,
      includeOrphanBranches,
      signal
    });

    let promoted = false;
    if (!reconciled.lease && hasQueuedTasks(reconciled.state)) {
      await promoteNextQueuedTaskIfIdle(workspaceRoot, signal);
      reconciled = await reconcileWorkspace(workspaceRoot, {
        waitMs: 0,
        includeOrphanBranches,
        signal
      });
      promoted = true;
    }

    // N1 fix: never tight-spin when a single bounded wait finishes with no state change.
    const afterSig = statusSignature(reconciled.state);
    if (!promoted && afterSig === beforeSig) {
      break;
    }
  }

  return reconciled;
}

export function formatTaskPublicView(task) {
  if (!task) return null;
  if (task.status === 'REPORTED' && task.compactSummary) {
    return task.compactSummary;
  }
  return {
    taskId: task.taskId,
    status: task.status,
    title: task.title,
    type: task.type,
    hard: Boolean(task.hard),
    role: task.role || null,
    mode: task.mode || null,
    attempt: task.attempt || 0,
    cli: task.cli || null,
    model: task.model || null,
    actualProviderFamily: task.actualProviderFamily || null,
    familyConfidence: task.familyConfidence || null,
    writerFamilies: task.writerFamilies || [],
    crossFamilyVerifiedAgainst: task.crossFamilyVerifiedAgainst || [],
    degradedFrom: task.degradedFrom || null,
    branch: task.branch || null,
    baseBranch: task.baseBranch || null,
    baseSha: task.baseSha || null,
    headSha: task.headSha || null,
    sessionReusable: Boolean(task.sessionReusable),
    sessionKey: task.sessionKey || null,
    sessionMode: task.sessionMode || null,
    agentWait: task.agentWait ?? null,
    pendingApproval: task.pendingApproval || null,
    risk: task.risk || [],
    referencePath: task.referencePath || null
  };
}

function inferActionTaskType(action) {
  const owner = String(action.owner || '').toLowerCase();
  const item = String(action.item || '').toLowerCase();

  if (owner.includes('architect') || owner.includes('架构')) {
    return { type: 'architecture', hard: false };
  }
  if (owner.includes('reviewer') || owner.includes('审')) {
    return { type: 'review', hard: true };
  }
  if (owner.includes('test') || owner.includes('测')) {
    return { type: 'test', hard: false };
  }
  if (owner.includes('coder-pro') || item.includes('状态机') || item.includes('指纹') || item.includes('重构')) {
    return { type: 'feature', hard: true };
  }
  if (owner.includes('coder')) {
    return { type: 'feature', hard: false };
  }
  if (item.includes('测试') || item.includes('smoke') || item.includes('verify')) {
    return { type: 'test', hard: false };
  }
  if (item.includes('文档') || item.includes('设计方案')) {
    return { type: 'architecture', hard: false };
  }
  return { type: 'feature', hard: false };
}

function readProtocolTimestampMs(protocolPath, fallbackIndexTs = null) {
  try {
    const parsed = JSON.parse(readFileSync(protocolPath, 'utf8'));
    if (parsed?.archivedAt) {
      const t = Date.parse(parsed.archivedAt);
      if (Number.isFinite(t)) return t;
    }
  } catch {}
  if (fallbackIndexTs) {
    const t = Date.parse(fallbackIndexTs);
    if (Number.isFinite(t)) return t;
  }
  try {
    return statSync(protocolPath).mtimeMs;
  } catch {
    return 0;
  }
}

function findLatestProtocolInDir(cabDir) {
  if (!existsSync(cabDir)) return null;
  let sessionKey = null;
  let indexTs = null;

  const indexJsonl = join(cabDir, 'index.jsonl');
  if (existsSync(indexJsonl)) {
    const lines = readFileSync(indexJsonl, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const rec = JSON.parse(lines[i]);
        if (rec?.session || rec?.runKey) {
          sessionKey = rec.session || rec.runKey;
          indexTs = rec.ts || null;
          break;
        }
      } catch {}
    }
  }

  if (!sessionKey && existsSync(join(cabDir, 'runs'))) {
    const dirs = readdirSync(join(cabDir, 'runs')).sort();
    for (let i = dirs.length - 1; i >= 0; i -= 1) {
      if (existsSync(join(cabDir, 'runs', dirs[i], 'protocol.json'))) {
        sessionKey = dirs[i];
        break;
      }
    }
  }

  if (!sessionKey) return null;
  const candidates = [
    join(cabDir, 'runs', sessionKey, 'protocol.json'),
    join(cabDir, sessionKey, 'protocol.json')
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      return {
        sessionKey,
        protocolPath: p,
        timestampMs: readProtocolTimestampMs(p, indexTs)
      };
    }
  }
  return null;
}

function resolveCabinetProtocolFile(workspaceRoot, cabinetSessionId) {
  const cabProDir = join(workspaceRoot, '.cabinet-pro');
  const cabDir = join(workspaceRoot, '.cabinet');
  if (!existsSync(cabProDir) && !existsSync(cabDir)) {
    throw new TeamExecutionError(
      'TEAM_CABINET_DIR_NOT_FOUND',
      `当前工作区 "${workspaceRoot}" 下不存在 .cabinet-pro 或 .cabinet 目录，请先运行 orca-cabinet-pro 或 orca-cabinet 完成议事结案。`
    );
  }

  const rawId = cabinetSessionId && cabinetSessionId !== 'latest' ? String(cabinetSessionId).trim() : null;
  if (rawId) {
    let searchDirs = [cabProDir, cabDir];
    let sessionKey = rawId;
    if (rawId.startsWith('pro:')) {
      searchDirs = [cabProDir];
      sessionKey = rawId.slice(4).trim();
    } else if (rawId.startsWith('cabinet:')) {
      searchDirs = [cabDir];
      sessionKey = rawId.slice(8).trim();
    }

    for (const dir of searchDirs) {
      if (!existsSync(dir)) continue;
      for (const p of [join(dir, 'runs', sessionKey, 'protocol.json'), join(dir, sessionKey, 'protocol.json')]) {
        if (existsSync(p)) {
          return { sessionKey, protocolPath: p };
        }
      }
    }

    throw new TeamExecutionError(
      'TEAM_PROTOCOL_NOT_FOUND',
      `未找到内阁场次 "${sessionKey}" 的议定书文件（已检查 .cabinet-pro/runs/${sessionKey}/protocol.json 与 .cabinet/runs/${sessionKey}/protocol.json）。`
    );
  }

  const latestPro = findLatestProtocolInDir(cabProDir);
  const latestCab = findLatestProtocolInDir(cabDir);

  if (latestPro && latestCab) {
    return latestPro.timestampMs >= latestCab.timestampMs ? latestPro : latestCab;
  }
  if (latestPro) return latestPro;
  if (latestCab) return latestCab;

  throw new TeamExecutionError(
    'TEAM_PROTOCOL_NOT_FOUND',
    `未在 "${workspaceRoot}" 的 .cabinet-pro 或 .cabinet 目录中找到任何已归档的内阁议定书 (protocol.json)。`
  );
}

export async function executeTeamTool(toolName, args = {}, signal) {
  try {
    const workspaceRoot = resolveWorkspaceRoot(args);

    switch (toolName) {
      case 'team_board': {
        const waitSeconds = args.taskId ? clampWaitSeconds(args.waitSeconds ?? 0) : 0;
        let reconciled;
        if (args.taskId && waitSeconds > 0) {
          reconciled = await waitForTasksProgress(workspaceRoot, {
            targetTaskIds: [args.taskId],
            waitSeconds,
            includeOrphanBranches: true,
            signal
          });
        } else {
          reconciled = await reconcileWorkspace(workspaceRoot, {
            waitMs: 0,
            includeOrphanBranches: true,
            signal
          });
          if (!reconciled.lease && hasQueuedTasks(reconciled.state)) {
            await promoteNextQueuedTaskIfIdle(workspaceRoot, signal);
            reconciled = await reconcileWorkspace(workspaceRoot, {
              waitMs: 0,
              includeOrphanBranches: true,
              signal
            });
          }
        }

        if (args.taskId) {
          const t = reconciled.state.tasks?.[args.taskId];
          if (!t) {
            throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
          }
          const pollingHint = buildPollingHint(workspaceRoot, t, reconciled.state);
          return {
            isError: false,
            payload: {
              ok: true,
              workspaceRoot,
              lease: reconciled.lease,
              orphanBranches: reconciled.orphanBranches,
              task: formatTaskPublicView(t),
              ...(pollingHint ? { pollingHint } : {})
            }
          };
        }

        const probe = await probeCliEnvironment({
          forceRefresh: Boolean(args.forceProbeRefresh),
          workspaceRoot,
          signal
        });
        const roles = buildBoardRoutingSummary(probe, workspaceRoot);
        const allTasks = (reconciled.state.taskOrder || []).map((id) =>
          formatTaskPublicView(reconciled.state.tasks[id])
        );

        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            orcaRunning: probe.orcaRunning,
            probedAt: probe.probedAt,
            lease: reconciled.lease,
            orphanBranches: reconciled.orphanBranches,
            roles,
            activeTaskCount: allTasks.filter((t) =>
              ['QUEUED', 'PENDING', 'RUNNING', 'AWAITING_APPROVAL'].includes(t.status)
            ).length,
            tasks: allTasks
          }
        };
      }

      case 'team_delegate': {
        const waitSeconds = clampWaitSeconds(args.waitSeconds);
        let reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });

        // Idempotency key deduplication
        if (args.idempotencyKey) {
          const existing = Object.values(reconciled.state.tasks || {}).find(
            (t) => t.idempotencyKey === args.idempotencyKey
          );
          if (existing) {
            return {
              isError: false,
              payload: {
                ok: true,
                deduplicatedByIdempotencyKey: true,
                workspaceRoot,
                task: formatTaskPublicView(existing)
              }
            };
          }
        }

        if (args.continueTaskId && !reconciled.state.tasks?.[args.continueTaskId]) {
          throw new TeamExecutionError(
            'TEAM_CONTINUE_TASK_NOT_FOUND',
            `拟原地复用会话的目标任务 "${args.continueTaskId}" 不存在。`
          );
        }

        const explicitReuseSourceId = args.continueTaskId || args.reuseBranchOfTaskId || null;
        const continueFromTask = explicitReuseSourceId
          ? reconciled.state.tasks?.[explicitReuseSourceId] || null
          : null;
        const allowSessionReuse =
          args.reuseSession !== undefined
            ? Boolean(args.reuseSession)
            : Boolean(explicitReuseSourceId);

        const taskId = makeTaskId(args.type);
        const launched = await launchPreparedTask({
          workspaceRoot,
          state: reconciled.state,
          taskDraft: {
            taskId,
            title: args.title,
            task: args.task,
            type: args.type,
            hard: Boolean(args.hard),
            files: args.files || [],
            targetTaskId: args.targetTaskId || null,
            reuseBranchOfTaskId: args.reuseBranchOfTaskId || null,
            continueTaskId: args.continueTaskId || null,
            idempotencyKey: args.idempotencyKey || null
          },
          attempt: 1,
          continueFromTask,
          allowSessionReuse,
          signal
        });

        reconciled = await waitForTasksProgress(workspaceRoot, {
          targetTaskIds: [taskId],
          waitSeconds,
          signal
        });

        const finalTask = reconciled.state.tasks[taskId];
        const pollingHint = buildPollingHint(workspaceRoot, finalTask, reconciled.state);
        return {
          isError: false,
          payload: {
            ok: true,
            deduplicatedByIdempotencyKey: false,
            workspaceRoot,
            sessionMode: launched.sessionMode,
            lease: reconciled.lease,
            task: formatTaskPublicView(finalTask),
            ...(pollingHint ? { pollingHint } : {})
          }
        };
      }

      case 'team_delegate_batch': {
        const cfg = loadTeamRolesConfig();
        const maxBatch = cfg.maxBatchSize ?? 4;
        const inputTasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (inputTasks.length === 0 || inputTasks.length > maxBatch) {
          throw new TeamExecutionError(
            'TEAM_INVALID_BATCH_SIZE',
            `team_delegate_batch 要求 tasks 数量在 1..${maxBatch} 之间（收到 ${inputTasks.length}）。`
          );
        }

        const waitSeconds = clampWaitSeconds(args.waitSeconds);
        let reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });

        if (reconciled.lease) {
          throw new TeamIsolationError(
            'TEAM_WORKSPACE_BUSY',
            `主工作树独占租约正被任务 "${reconciled.lease.taskId}" 持有，无法启动新的批量队列。`,
            { activeLease: reconciled.lease }
          );
        }

        // Pre-validate clean working tree upfront before queuing batch
        const gitState = await inspectGitWorkspace(workspaceRoot, { signal });
        if (!gitState.isGitRepo || !gitState.hasHeadCommit) {
          throw new TeamIsolationError('TEAM_NOT_GIT_REPO', `工作区 "${workspaceRoot}" 不是有效的 Git 仓库。`);
        }
        const dirty = [...gitState.status.trackedModified, ...gitState.status.untracked];
        if (dirty.length > 0) {
          throw new TeamIsolationError(
            'TEAM_DIRTY_WORKING_TREE',
            `批量委派前工作树存在脏文件：${dirty.slice(0, 15).join(', ')}`,
            { dirtyFiles: dirty }
          );
        }

        const probe = await probeCliEnvironment({ workspaceRoot, signal });
        const batchTaskIds = [];

        for (const item of inputTasks) {
          // Validate routing upfront so invalid task types fail immediately
          resolveRoleRoute({
            type: item.type,
            hard: Boolean(item.hard),
            targetTask: item.targetTaskId ? reconciled.state.tasks?.[item.targetTaskId] : null,
            state: reconciled.state,
            probe,
            workspaceRoot
          });

          const taskId = makeTaskId(item.type);
          batchTaskIds.push(taskId);
          reconciled.state = appendTeamEvent(workspaceRoot, {
            type: 'task_queued',
            taskId,
            payload: {
              taskId,
              status: 'QUEUED',
              title: item.title,
              task: item.task,
              type: item.type,
              hard: Boolean(item.hard),
              files: item.files || [],
              targetTaskId: item.targetTaskId || null,
              reuseBranchOfTaskId: item.reuseBranchOfTaskId || null,
              idempotencyKey: item.idempotencyKey || null,
              queuedAt: new Date().toISOString()
            }
          }).state;
        }

        await promoteNextQueuedTaskIfIdle(workspaceRoot, signal);
        reconciled = await waitForTasksProgress(workspaceRoot, {
          targetTaskIds: batchTaskIds,
          waitSeconds,
          signal
        });

        const activeBatchTask = batchTaskIds
          .map((id) => reconciled.state.tasks[id])
          .find((t) => t && ['PENDING', 'RUNNING', 'AWAITING_APPROVAL'].includes(t.status));
        const pollingHint = buildPollingHint(workspaceRoot, activeBatchTask, reconciled.state);
        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            executionModel: 'main-worktree-exclusive-fifo',
            lease: reconciled.lease,
            tasks: batchTaskIds.map((id) => formatTaskPublicView(reconciled.state.tasks[id])),
            ...(pollingHint ? { pollingHint } : {})
          }
        };
      }

      case 'team_approve': {
        const waitSeconds = clampWaitSeconds(args.waitSeconds);
        let reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });
        const task = reconciled.state.tasks?.[args.taskId];
        if (!task) {
          throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
        }

        // Idempotent replay if already approved
        const alreadyHandled = (task.approvals || []).find((a) => a.requestId === args.requestId);
        if (alreadyHandled) {
          return {
            isError: false,
            payload: {
              ok: true,
              idempotentReplay: true,
              approval: alreadyHandled,
              task: formatTaskPublicView(task)
            }
          };
        }

        if (task.status !== 'AWAITING_APPROVAL' || !task.pendingApproval) {
          throw new TeamExecutionError(
            'TEAM_NOT_AWAITING_APPROVAL',
            `任务 "${args.taskId}" 当前状态为 "${task.status}"，不存在待审批请求。`
          );
        }

        if (args.requestId && task.pendingApproval.requestId !== args.requestId) {
          throw new TeamExecutionError(
            'TEAM_APPROVAL_REQUEST_MISMATCH',
            `requestId 不匹配：当前挂起请求为 "${task.pendingApproval.requestId}"，收到 "${args.requestId}"。`
          );
        }

        const safety = await verifyApprovalSafety({
          workspaceRoot,
          task,
          decision: args.decision,
          acknowledgeHighRiskDiff: Boolean(args.acknowledgeHighRiskDiff),
          acknowledgeCriticalTamper: Boolean(args.acknowledgeCriticalTamper),
          signal
        });

        const orcaContext = await ensureTeamCoordinator(workspaceRoot, {
          existingOrca: reconciled.state.orca,
          signal
        });

        const relayRes = await relayApprovalDecision({
          workspaceRoot,
          orcaContext,
          pendingApproval: task.pendingApproval,
          decision: args.decision,
          reason: args.reason || '',
          signal
        });

        const approvalRecord = {
          requestId: task.pendingApproval.requestId,
          decision: args.decision,
          reason: args.reason || '',
          acknowledgeHighRiskDiff: Boolean(args.acknowledgeHighRiskDiff),
          highRiskFilesAtApproval: safety.highRiskFiles,
          channel: relayRes.channel,
          resolvedAt: new Date().toISOString()
        };

        appendTeamEvent(workspaceRoot, {
          type: 'task_approval_resolved',
          taskId: task.taskId,
          payload: { approvalRecord }
        });

        reconciled = await waitForTasksProgress(workspaceRoot, {
          targetTaskIds: [task.taskId],
          waitSeconds,
          signal
        });

        const approvedTask = reconciled.state.tasks[task.taskId];
        const pollingHint = buildPollingHint(workspaceRoot, approvedTask, reconciled.state);
        return {
          isError: false,
          payload: {
            ok: true,
            approval: approvalRecord,
            task: formatTaskPublicView(approvedTask),
            ...(pollingHint ? { pollingHint } : {})
          }
        };
      }

      case 'team_steer': {
        const waitSeconds = clampWaitSeconds(args.waitSeconds);
        let reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });
        const task = reconciled.state.tasks?.[args.taskId];
        if (!task) {
          throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
        }

        if (task.status === 'RUNNING' && task.orcaDispatchId && reconciled.state.orca?.coordinatorHandle) {
          // If still actively running in Orca, deliver follow-up instruction via Orca mailbox
          const paths = ensureTeamDirs(workspaceRoot);
          const bodyPath = join(paths.briefingsDir, `${task.taskId}-inflight-${Date.now()}.md`);
          writeFileSync(bodyPath, `[STEER INSTRUCTION] ${args.instruction}\n`, 'utf8');

          const sendRes = await execOrca(
            [
              'orchestration',
              'send',
              '--environment=local',
              `--to=dispatch:${task.orcaDispatchId}`,
              `--subject=[Team Steer] ${task.title}`,
              `--body-file=${bodyPath}`,
              `--from=${reconciled.state.orca.coordinatorHandle}`
            ],
            { cwd: workspaceRoot, timeoutMs: 12_000, signal }
          );
          // N2 fix: never silently swallow failed in-flight steer sends!
          if (sendRes.exitCode !== 0 || sendRes.parsed?.ok === false) {
            throw new TeamExecutionError(
              'TEAM_STEER_SEND_FAILED',
              `运行中 steer 指令投递失败：${sendRes.parsed?.error?.message || sendRes.stderr || sendRes.stdout || `exit ${sendRes.exitCode}`}`
            );
          }
          reconciled = await waitForTasksProgress(workspaceRoot, {
            targetTaskIds: [task.taskId],
            waitSeconds,
            signal
          });
          const steeredInFlight = reconciled.state.tasks[task.taskId];
          const pollingHint = buildPollingHint(workspaceRoot, steeredInFlight, reconciled.state);
          return {
            isError: false,
            payload: {
              ok: true,
              steerMode: 'in-flight-mail',
              task: formatTaskPublicView(steeredInFlight),
              ...(pollingHint ? { pollingHint } : {})
            }
          };
        }

        if (task.status !== 'REPORTED') {
          throw new TeamExecutionError(
            'TEAM_INVALID_STEER_STATE',
            `任务 "${args.taskId}" 当前状态为 "${task.status}"，仅 RUNNING 或 REPORTED 状态的任务支持 team_steer。`
          );
        }

        const nextAttempt = (task.attempt || 1) + 1;
        let prevRef = null;
        if (task.referencePath && existsSync(task.referencePath)) {
          try {
            prevRef = JSON.parse(readFileSync(task.referencePath, 'utf8'));
          } catch {}
        }

        const launched = await launchPreparedTask({
          workspaceRoot,
          state: reconciled.state,
          taskDraft: task,
          attempt: nextAttempt,
          steerContext: {
            instruction: args.instruction,
            changedFiles: prevRef?.facts?.changedFiles || [],
            diffStat: prevRef?.facts?.diffStat || '',
            previousExcerpt: prevRef?.agentReport?.excerpt || ''
          },
          continueFromTask: task,
          allowSessionReuse: true,
          signal
        });

        reconciled = await waitForTasksProgress(workspaceRoot, {
          targetTaskIds: [task.taskId],
          waitSeconds,
          signal
        });

        const steeredTask = reconciled.state.tasks[task.taskId];
        const steerMode =
          launched.sessionMode === 'fresh' || launched.sessionMode === 'cold-start-fallback'
            ? 'same-branch-cold-start'
            : 'in-place-followup';
        const pollingHint = buildPollingHint(workspaceRoot, steeredTask, reconciled.state);
        return {
          isError: false,
          payload: {
            ok: true,
            steerMode,
            sessionMode: launched.sessionMode,
            attempt: nextAttempt,
            task: formatTaskPublicView(steeredTask),
            ...(pollingHint ? { pollingHint } : {})
          }
        };
      }

      case 'team_inspect': {
        // Pure local fast path — skips `reconcileWorkspace()` per Cabinet Decision #7!
        const state = loadOrRebuildTeamState(workspaceRoot);
        const task = state.tasks?.[args.taskId];
        if (!task) {
          throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
        }

        const { referencesDir } = getTeamPaths(workspaceRoot);
        const refPath = task.referencePath || join(referencesDir, `${task.taskId}.json`);
        let reference = null;
        if (existsSync(refPath)) {
          try {
            reference = JSON.parse(readFileSync(refPath, 'utf8'));
          } catch {}
        }

        let fullDiff = null;
        if (args.includeFullDiff && task.baseSha) {
          const targetRef = task.headSha || task.branch || 'HEAD';
          const diffRes = await execGitSafe(['diff', `${task.baseSha}..${targetRef}`], {
            cwd: workspaceRoot,
            signal
          });
          if (diffRes.exitCode === 0) {
            fullDiff =
              diffRes.stdout.length > 65_536
                ? `${diffRes.stdout.slice(0, 65_536)}\n...[truncated at 64KB]...`
                : diffRes.stdout;
          }
        }

        let terminalTail = null;
        if (args.includeTerminalTail && task.orcaDispatchId) {
          const readRes = await execOrca(
            ['orchestration', 'worker-read', `--dispatch=${task.orcaDispatchId}`, '--source=auto', '--limit=40'],
            { cwd: workspaceRoot, timeoutMs: 10_000, signal }
          );
          terminalTail = readRes.parsed?.result || null;
        }

        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            taskStatus: task.status,
            reference: reference || formatTaskPublicView(task),
            ...(fullDiff !== null ? { fullDiff } : {}),
            ...(terminalTail !== null ? { terminalTail } : {})
          }
        };
      }

      case 'team_interrupt': {
        const reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });
        const task = reconciled.state.tasks?.[args.taskId];
        if (!task) {
          throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
        }

        if (task.orcaDispatchId && ['RUNNING', 'AWAITING_APPROVAL', 'PENDING'].includes(task.status)) {
          await stopAndReleaseTeamWorker(task.orcaDispatchId, { cwd: workspaceRoot, signal });
        }

        let cleanupDetails = null;
        if (args.discardBranch) {
          cleanupDetails = await mergeOrDiscardTaskBranch({
            workspaceRoot,
            task,
            action: 'discard',
            signal
          });
        } else {
          // Ensure we return to `baseBranch` and release lease even if keeping `team/<taskId>` branch
          if (task.baseBranch && task.baseBranch !== 'HEAD') {
            const gitInfo = await inspectGitWorkspace(workspaceRoot, { signal });
            if (gitInfo.isGitRepo && gitInfo.currentBranch !== task.baseBranch) {
              await execGitSafe(['checkout', '-f', task.baseBranch], { cwd: gitInfo.gitRoot, signal });
            }
          }
          clearWorkspaceLease(workspaceRoot, task.taskId);
        }

        const updated = appendTeamEvent(workspaceRoot, {
          type: 'task_aborted',
          taskId: task.taskId,
          payload: {
            discardedBranch: Boolean(args.discardBranch),
            cleanupDetails,
            sessionReusable: false,
            abortedAt: new Date().toISOString()
          }
        });

        await promoteNextQueuedTaskIfIdle(workspaceRoot, signal);

        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            task: formatTaskPublicView(updated.state.tasks[task.taskId]),
            cleanupDetails
          }
        };
      }

      case 'team_merge': {
        const reconciled = await reconcileWorkspace(workspaceRoot, { waitMs: 0, signal });
        const task = reconciled.state.tasks?.[args.taskId];
        if (!task) {
          throw new TeamExecutionError('TEAM_TASK_NOT_FOUND', `任务 "${args.taskId}" 不存在。`);
        }

        const action = args.action || 'merge';
        const strategy = args.strategy || 'no-ff';
        const mergeOutcome = await mergeOrDiscardTaskBranch({
          workspaceRoot,
          task,
          action,
          strategy,
          acknowledgeRisks: Boolean(args.acknowledgeRisks),
          acknowledgeCriticalTamper: Boolean(args.acknowledgeCriticalTamper),
          signal
        });

        if (task.orcaDispatchId) {
          await releaseTeamWorker(task.orcaDispatchId, { cwd: workspaceRoot, signal });
        }

        const updated = appendTeamEvent(workspaceRoot, {
          type: action === 'discard' ? 'task_discarded' : 'task_merged',
          taskId: task.taskId,
          payload: {
            mergeOutcome,
            sessionReusable: false,
            completedAt: new Date().toISOString()
          }
        });

        const orphanBranches = await listOrphanTeamBranches(workspaceRoot, updated.state, signal);

        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            ...mergeOutcome,
            orphanBranches,
            task: formatTaskPublicView(updated.state.tasks[task.taskId])
          }
        };
      }

      case 'team_from_protocol': {
        // Pure local fast path — reads `.cabinet-pro/runs/<runKey>/protocol.json` or `.cabinet/runs/<runKey>/protocol.json`
        const { sessionKey, protocolPath } = resolveCabinetProtocolFile(
          workspaceRoot,
          args.cabinetSessionId
        );

        let protocol;
        try {
          protocol = JSON.parse(readFileSync(protocolPath, 'utf8'));
        } catch (err) {
          throw new TeamExecutionError(
            'TEAM_INVALID_PROTOCOL_JSON',
            `无法解析议定书 JSON (${protocolPath})：${err.message}`
          );
        }

        if (protocol?.schemaVersion !== 2) {
          throw new TeamExecutionError(
            'TEAM_INVALID_PROTOCOL_SCHEMA',
            `议定书 schemaVersion 校验失败：期望 2，实际收到 ${JSON.stringify(protocol?.schemaVersion)}。`
          );
        }

        if (!Array.isArray(protocol.actions) || protocol.actions.length === 0) {
          throw new TeamExecutionError(
            'TEAM_EMPTY_PROTOCOL_ACTIONS',
            `议定书 "${sessionKey}" 的 actions[] 为空，无法生成工程施工任务草案。`
          );
        }

        const safeSessionKey = String(sessionKey).replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '-');
        const paths = ensureTeamDirs(workspaceRoot);
        const workflowInputPath = join(paths.workflowInputsDir, `protocol-${safeSessionKey}.md`);

        const mdLines = [
          `# 内阁议定书施工背景单 (\`${sessionKey}\`)`,
          '',
          `- 来源引擎: \`${protocol.engine || 'orca-cabinet'}\``,
          `- 来源议定书: \`${protocolPath}\``,
          `- 场景 / 档位: \`${protocol.scene || 'coding'}\` / \`${protocol.tier || 'standard'}\``,
          `- 议题: ${protocol.topic || ''}`,
          `- 结案摘要: ${protocol.brief || ''}`,
          ''
        ];

        if (protocol.piaoni && typeof protocol.piaoni === 'object') {
          mdLines.push('## 首辅票拟方略与证伪红线 (`piaoni`)');
          if (protocol.piaoni.primaryRecommendation) {
            mdLines.push(`- **主推正本**: ${protocol.piaoni.primaryRecommendation}`);
          }
          if (protocol.piaoni.alternativeOption) {
            mdLines.push(`- **备选副本**: ${protocol.piaoni.alternativeOption}`);
          }
          if (Array.isArray(protocol.piaoni.rejectedReasons) && protocol.piaoni.rejectedReasons.length > 0) {
            mdLines.push(`- **弃用理由**: ${protocol.piaoni.rejectedReasons.join('；')}`);
          }
          if (
            Array.isArray(protocol.piaoni.falsificationConditions) &&
            protocol.piaoni.falsificationConditions.length > 0
          ) {
            mdLines.push(`- **证伪红线**: ${protocol.piaoni.falsificationConditions.join('；')}`);
          }
          mdLines.push('');
        }

        mdLines.push(
          '## 绑定工程裁决 (`decisions[]`)',
          ...(protocol.decisions || []).map((d, i) => `${i + 1}. ${d}`),
          '',
          '## 少数派保留意见与施工注意项 (`dissent[]`)',
          ...((protocol.dissent && protocol.dissent.length > 0)
            ? protocol.dissent.map((d) => `- ${d}`)
            : ['- (无保留意见)']),
          '',
          '## 行动清单 (`actions[]`)',
          ...protocol.actions.map((a, i) => `${i + 1}. **[${a.due}] (${a.owner})** ${a.item}`)
        );
        writeFileSync(workflowInputPath, `${mdLines.join('\n')}\n`, 'utf8');

        const draftTasks = protocol.actions.map((act, idx) => {
          const inferred = inferActionTaskType(act);
          return {
            index: idx + 1,
            due: act.due,
            ownerHint: act.owner,
            recommendedType: inferred.type,
            recommendedHard: inferred.hard,
            title: `[${act.due}] ${String(act.item).slice(0, 64)}`,
            task: `${act.item}\n\n请严格遵循共享内阁议定书背景单：${workflowInputPath}`,
            files: [workflowInputPath]
          };
        });

        return {
          isError: false,
          payload: {
            ok: true,
            workspaceRoot,
            engine: protocol.engine || 'orca-cabinet',
            cabinetSessionId: sessionKey,
            protocolPath,
            workflowInputPath,
            brief: protocol.brief,
            decisionsCount: (protocol.decisions || []).length,
            dissentCount: (protocol.dissent || []).length,
            draftTasks
          }
        };
      }

      default:
        throw new TeamExecutionError('TEAM_UNKNOWN_TOOL', `未知工具: ${toolName}`);
    }
  } catch (err) {
    if (
      err instanceof TeamExecutionError ||
      err instanceof TeamIsolationError ||
      err instanceof TeamRoutingError ||
      err instanceof TeamApprovalError
    ) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            details: err.details || {}
          }
        }
      };
    }

    return {
      isError: true,
      payload: {
        ok: false,
        error: {
          code: 'TEAM_INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err)
        }
      }
    };
  }
}
