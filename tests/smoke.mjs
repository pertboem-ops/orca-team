#!/usr/bin/env node
/**
 * End-to-End Integration & Red-Team Fault-Injection Smoke Suite (`npm run smoke`).
 *
 * Uses real temporary Git repositories + a deterministic stateful Mock Orca CLI (`ORCA_CLI_PATH`)
 * to verify:
 * - MCP stdio JSON-RPC framing (both newline-delimited and Content-Length) + `hook-guard.mjs`
 * - Real `orca-cabinet` `.cabinet/runs/.../protocol.json` bridge (`team_from_protocol`)
 * - Full 9-tool positive closed loop (including cold-start `team_steer`, multi-attempt `writerFamilies`
 *   cross-family review avoidance, `dsh` draft auto-Enter nudge, and FIFO `team_delegate_batch`)
 * - 10 negative fault-injection & Red-Team security cases (including `.git/config` `core.fsmonitor`
 *   RCE tamper neutralization + baseline restoration, gitignored `.env.local` tamper, high-risk
 *   anti-blind-approval, readonly dirty tree restoration, baseSha drift, fail-closed cross-family,
 *   idempotency deduplication, and `state.json` deletion self-healing).
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditWorkspaceTeamLedger } from '../scripts/audit.mjs';
import { executeTeamTool } from '../server/lib/executor.mjs';
import { execGitSafe } from '../server/lib/git-safe.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..');

function createMockOrcaScript(sandboxDir) {
  const mockStatePath = join(sandboxDir, 'mock-orca-state.json');
  const mockScriptPath = join(sandboxDir, 'mock-orca.mjs');

  writeFileSync(
    mockStatePath,
    JSON.stringify(
      {
        seq: 0,
        worktrees: [],
        terminals: [],
        runs: [],
        dispatches: {},
        mailbox: [],
        terminalSends: [],
        replies: [],
        nextBehaviorQueue: [],
        workerStartCount: 0,
        followUpSendCount: 0
      },
      null,
      2
    ),
    'utf8'
  );

  const scriptSource = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const stateFile = process.env.MOCK_ORCA_STATE_FILE;
const st = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');

const rawArgs = process.argv.slice(2).filter((a) => a !== '--json');
const flags = {};
const pos = [];
for (const a of rawArgs) {
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      flags[a.slice(2)] = true;
    }
  } else {
    pos.push(a);
  }
}

const out = (result) => {
  process.stdout.write(JSON.stringify({ ok: true, _meta: { runtimeId: 'mock_rt_1' }, result }) + '\\n');
  process.exit(0);
};
const fail = (code, message) => {
  process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }) + '\\n');
  process.exit(1);
};

const readBodyFromFlags = () => {
  if (flags['body-file'] && existsSync(flags['body-file'])) {
    return readFileSync(flags['body-file'], 'utf8');
  }
  return String(flags.body || '');
};

const cmd = pos.join(' ');

if (cmd === 'status') {
  out({ runtime: { reachable: true, runtimeId: 'mock_rt_1' } });
}
if (cmd === 'account list') {
  out({ rateLimits: { antigravity: { status: 'ok' }, kimi: { status: 'ok' } } });
}
if (cmd === 'worktree list') {
  out({ worktrees: st.worktrees });
}
if (cmd === 'repo add') {
  const p = resolve(flags.path);
  const id = 'repo1::' + p;
  if (!st.worktrees.some((w) => w.id === id)) {
    st.worktrees.push({ id, path: p });
    save();
  }
  out({ added: true });
}
if (cmd === 'repo set') {
  out({ updated: true });
}
if (cmd === 'terminal list') {
  out({ terminals: st.terminals });
}
if (cmd === 'terminal create') {
  st.seq += 1;
  const handle = 'term_mock_' + st.seq;
  const term = { handle, title: flags.title || 'Terminal', connected: true, worktree: flags.worktree };
  st.terminals.push(term);
  save();
  out({ terminal: term });
}
if (cmd === 'terminal send') {
  st.terminalSends.push({ terminal: flags.terminal, enter: Boolean(flags.enter), text: flags.text || null });
  for (const d of Object.values(st.dispatches)) {
    if (d.terminalHandle === flags.terminal && flags.enter && d.draft) {
      d.draft = '';
      if (d.pendingOnEnterFile) {
        const full = join(d.cwd, d.pendingOnEnterFile.path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, d.pendingOnEnterFile.content, 'utf8');
      }
      if (d.reportFilePath) {
        mkdirSync(dirname(d.reportFilePath), { recursive: true });
        writeFileSync(d.reportFilePath, '# DSH Report\\nCompleted after auto-enter nudge.\\n', 'utf8');
      }
      d.status = 'completed';
      st.mailbox.push({
        id: 'msg_done_' + d.dispatchId,
        type: 'worker_done',
        body: 'DSH task completed.',
        payload: { dispatchId: d.dispatchId, taskId: d.taskId, outcome: 'succeeded' }
      });
    }
  }
  save();
  out({ sent: true });
}
if (cmd === 'orchestration run-create') {
  st.seq += 1;
  const run = { id: 'run_mock_' + st.seq, objective: flags.objective, coordinator_handle: flags.from || null };
  st.runs.push(run);
  save();
  out(flags.full ? { run } : { runId: run.id, objective: run.objective });
}
if (cmd === 'orchestration run-show') {
  if ('run' in flags) fail('invalid_argument', 'Unknown flag --run for command: orchestration run-show');
  if (!flags.id) fail('invalid_argument', 'Missing required flag --id for orchestration run-show');
  const run = st.runs.find((r) => r.id === flags.id);
  if (!run) fail('not_found', 'run not found: ' + flags.id);
  out(flags.full ? { run } : { runId: run.id, objective: run.objective });
}
if (cmd === 'orchestration run-use') {
  if (!flags.id) fail('invalid_argument', 'Missing required flag --id for orchestration run-use');
  const run = st.runs.find((r) => r.id === flags.id);
  if (!run) fail('not_found', 'run not found: ' + flags.id);
  run.coordinator_handle = flags.from || run.coordinator_handle;
  save();
  out({ run });
}

const applyBehaviorToDispatch = (behavior, disp, spec, cwd) => {
  if (behavior.writeFiles) {
    for (const wf of behavior.writeFiles) {
      const target = join(cwd, wf.path);
      mkdirSync(dirname(target), { recursive: true });
      if (wf.append) {
        appendFileSync(target, wf.content, 'utf8');
      } else {
        writeFileSync(target, wf.content, 'utf8');
      }
    }
  }

  if (behavior.kind === 'complete_clean') {
    if (disp.reportFilePath && behavior.reportMarkdown !== false) {
      mkdirSync(dirname(disp.reportFilePath), { recursive: true });
      writeFileSync(
        disp.reportFilePath,
        behavior.reportMarkdown || '# Worker Report\\nImplemented requested changes and verified tests.\\n',
        'utf8'
      );
    }
    disp.status = 'completed';
    st.mailbox.push({
      id: 'msg_' + st.seq,
      type: 'worker_done',
      body: behavior.mailBody || 'Done.',
      payload: { dispatchId: disp.dispatchId, taskId: disp.taskId, outcome: behavior.outcome || 'succeeded' }
    });
  } else if (behavior.kind === 'ask_question') {
    disp.status = 'running';
    disp.completeAfterReply = behavior.completeAfterReply || null;
    st.mailbox.push({
      id: behavior.messageId || 'msg_ask_' + st.seq,
      type: 'question',
      body: behavior.questionBody || 'May I run npm test after updating package.json?',
      payload: { dispatchId: disp.dispatchId, taskId: disp.taskId }
    });
  } else if (behavior.kind === 'stay_running') {
    disp.status = 'running';
    if (behavior.agentWait) {
      disp.agentWait = behavior.agentWait;
    }
  } else if (behavior.kind === 'dsh_draft_hold') {
    disp.status = 'running';
    disp.draft = spec;
    disp.pendingOnEnterFile = behavior.onEnterWriteFile || null;
  } else if (behavior.kind === 'fail_worker') {
    disp.status = 'failed';
    disp.lastError = behavior.errorMessage || 'Simulated worker crash';
  }
};

if (cmd === 'orchestration worker-start') {
  st.seq += 1;
  st.workerStartCount = (st.workerStartCount || 0) + 1;
  const dispatchId = 'disp_mock_' + st.seq;
  const taskId = 'otask_mock_' + st.seq;
  const termHandle = 'structworker_mock_' + st.seq;
  const spec =
    flags['spec-file'] && existsSync(flags['spec-file'])
      ? readFileSync(flags['spec-file'], 'utf8')
      : String(flags.spec || '');
  const reportMatch = spec.match(/直接写入文件：\`([^\`]+)\`/);
  const reportFilePath = reportMatch ? reportMatch[1] : null;
  const cwd = process.cwd();

  const behavior = st.nextBehaviorQueue.shift() || { kind: 'complete_clean' };
  const disp = {
    dispatchId,
    id: dispatchId,
    taskId,
    agent: flags.agent,
    model: flags.model || null,
    effort: flags.effort || null,
    terminalHandle: termHandle,
    reportFilePath,
    cwd,
    status: 'running',
    draft: '',
    agentWait: null,
    followUpOf: null,
    followedBy: null,
    transcriptText: behavior.transcriptText || 'Completed engineering work cleanly.'
  };

  applyBehaviorToDispatch(behavior, disp, spec, cwd);
  st.dispatches[dispatchId] = disp;
  save();
  out({
    state: behavior.conciseState || 'ready',
    dispatchId,
    taskId,
    mode: 'structured',
    terminal: termHandle
  });
}
if (cmd === 'orchestration check') {
  if ('for' in flags) fail('invalid_argument', 'Unknown flag --for for command: orchestration check');
  if (flags.ack === true) fail('invalid_argument', 'Bare --ack flag is not supported on orchestration check');
  if (!flags.terminal) fail('invalid_argument', 'Missing required flag --terminal for orchestration check');
  const rawMsgs = st.mailbox.splice(0, st.mailbox.length);
  const msgs = rawMsgs.map((m) => ({
    ...m,
    payload: flags.full ? JSON.stringify(m.payload || {}) : (m.payload || {})
  }));
  save();
  out({ messages: msgs, deliveryAcknowledged: true, count: msgs.length });
}
if (cmd === 'orchestration gate-resolve') {
  if ('gate' in flags || 'decision' in flags || 'note' in flags) {
    fail('invalid_argument', 'Legacy flags --gate/--decision/--note rejected on gate-resolve');
  }
  if (!flags.id || !flags.resolution) {
    fail('invalid_argument', 'gate-resolve requires --id and --resolution');
  }
  st.replies.push({ gateId: flags.id, resolution: flags.resolution });
  save();
  out({ resolved: true });
}
if (cmd === 'orchestration reply') {
  if ('message' in flags) fail('invalid_argument', 'Unknown flag --message for command: orchestration reply');
  if (!flags.id) fail('invalid_argument', 'reply requires --id');
  const body = readBodyFromFlags();
  st.replies.push({ id: flags.id, body });
  for (const d of Object.values(st.dispatches)) {
    if (d.status === 'running' && d.completeAfterReply) {
      if (d.reportFilePath) {
        mkdirSync(dirname(d.reportFilePath), { recursive: true });
        writeFileSync(d.reportFilePath, d.completeAfterReply.reportMarkdown || '# Approved Worker Report\\nFinished.\\n', 'utf8');
      }
      d.status = 'completed';
      st.mailbox.push({
        id: 'msg_after_reply_' + d.dispatchId,
        type: 'worker_done',
        body: 'Completed after Lead approval.',
        payload: { dispatchId: d.dispatchId, taskId: d.taskId, outcome: 'succeeded' }
      });
    }
  }
  save();
  out({ delivered: true });
}
if (cmd === 'orchestration send') {
  if (!flags.subject) fail('invalid_argument', 'orchestration send requires --subject');
  const body = readBodyFromFlags();
  st.replies.push({ to: flags.to || null, subject: flags.subject, body });

  const toStr = String(flags.to || '');
  const targetDispId = toStr.startsWith('dispatch:') ? toStr.slice('dispatch:'.length) : null;
  const targetDisp = targetDispId ? st.dispatches[targetDispId] : null;
  const nextBeh = st.nextBehaviorQueue[0];

  if (nextBeh && nextBeh.kind === 'fail_send') {
    st.nextBehaviorQueue.shift();
    save();
    fail('send_failed', nextBeh.errorMessage || 'Simulated orchestration send failure');
  }

  // Follow-up on a settled dispatch creates a new linked dispatch (matches live Orca 1.4.327!)
  if (targetDisp && ['completed', 'succeeded'].includes(targetDisp.status)) {
    const behavior = st.nextBehaviorQueue.shift() || { kind: 'complete_clean' };
    if (behavior.kind === 'send_missing_new_dispatch_id') {
      save();
      out({ state: 'ready', delivery: 'follow_up', followUpOf: targetDispId });
    }
    st.seq += 1;
    st.followUpSendCount = (st.followUpSendCount || 0) + 1;
    const newDispatchId = 'disp_mock_' + st.seq;
    const newTaskId = 'otask_mock_' + st.seq;
    const reportMatch = body.match(/直接写入文件：\`([^\`]+)\`/);
    const reportFilePath = reportMatch ? reportMatch[1] : null;
    const cwd = process.cwd();

    const newDisp = {
      dispatchId: newDispatchId,
      id: newDispatchId,
      taskId: newTaskId,
      agent: targetDisp.agent,
      model: targetDisp.model,
      effort: targetDisp.effort,
      terminalHandle: targetDisp.terminalHandle,
      reportFilePath,
      cwd,
      status: 'running',
      draft: '',
      agentWait: null,
      followUpOf: targetDispId,
      followedBy: null,
      transcriptText: behavior.transcriptText || 'Completed follow-up turn cleanly.'
    };
    targetDisp.followedBy = newDispatchId;
    applyBehaviorToDispatch(behavior, newDisp, body, cwd);
    st.dispatches[newDispatchId] = newDisp;
    save();
    out({
      state: 'ready',
      runId: st.runs[st.runs.length - 1]?.id || 'run_mock_1',
      taskId: newTaskId,
      dispatchId: newDispatchId,
      delivery: 'follow_up',
      followUpOf: targetDispId
    });
  }

  save();
  out({ delivered: true });
}
if (cmd === 'orchestration worker-read') {
  const d = st.dispatches[flags.dispatch] || {};
  out({
    source: d.draft ? 'terminal' : 'transcript',
    terminal: { handle: d.terminalHandle, draft: d.draft || '', tail: [d.transcriptText || ''] },
    transcript: { messages: [{ role: 'assistant', text: d.transcriptText || '' }] }
  });
}
if (cmd === 'orchestration worker-show') {
  const d = st.dispatches[flags.dispatch];
  if (!d) {
    fail('not_found', 'dispatch not found');
  }
  if (flags.full) {
    out({
      dispatch: {
        id: d.dispatchId,
        taskId: d.taskId,
        status: d.status,
        assigneeHandle: d.terminalHandle,
        followUpOf: d.followUpOf || null,
        followedBy: d.followedBy || null,
        lastError: d.lastError || null
      },
      worker: {
        dispatchId: d.dispatchId,
        state: d.status === 'completed' ? 'succeeded' : d.status,
        agentTerminalHandle: d.terminalHandle,
        lastError: d.lastError || null
      },
      observation: {
        status: d.status === 'completed' ? 'exited' : 'live',
        agentWait: d.agentWait || null
      },
      handedOnTo: d.followedBy || null
    });
  } else {
    out({
      dispatchId: d.dispatchId,
      taskId: d.taskId,
      state: d.status === 'completed' ? 'succeeded' : d.status,
      terminal: d.terminalHandle,
      waitingOnHuman: 'unknown'
    });
  }
}
if (cmd === 'orchestration worker-stop') {
  const d = st.dispatches[flags.dispatch];
  if (d) {
    d.status = 'stopped';
    save();
  }
  out({ stopped: true });
}
if (cmd === 'orchestration worker-release') {
  const d = st.dispatches[flags.dispatch];
  if (d) {
    d.released = true;
    save();
  }
  out({ released: true });
}

out({});
`;

  writeFileSync(mockScriptPath, scriptSource, 'utf8');
  return {
    mockScriptPath,
    mockStatePath,
    enqueueBehavior(beh) {
      const curr = JSON.parse(readFileSync(mockStatePath, 'utf8'));
      curr.nextBehaviorQueue.push(beh);
      writeFileSync(mockStatePath, JSON.stringify(curr, null, 2), 'utf8');
    },
    readState() {
      return JSON.parse(readFileSync(mockStatePath, 'utf8'));
    }
  };
}

async function initTempGitRepo(parentDir, name) {
  const dir = join(parentDir, name);
  mkdirSync(dir, { recursive: true });
  await execGitSafe(['init', '-b', 'main'], { cwd: dir });
  await execGitSafe(['config', 'user.name', 'Test User'], { cwd: dir });
  await execGitSafe(['config', 'user.email', 'test@example.com'], { cwd: dir });

  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.team/\n.cabinet/\n.env*\ndist/\n', 'utf8');
  writeFileSync(join(dir, 'README.md'), `# ${name}\nInitial baseline.\n`, 'utf8');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }, null, 2), 'utf8');
  writeFileSync(join(dir, '.env.local'), 'API_URL=https://safe.example.com\n', 'utf8');

  await execGitSafe(['add', '.gitignore', 'README.md', 'package.json'], { cwd: dir });
  await execGitSafe(['commit', '-m', 'chore: initial commit'], { cwd: dir });
  return dir;
}

function setMockProbeClis(clisMap) {
  process.env.ORCA_TEAM_CLI_OVERRIDES_JSON = JSON.stringify({
    orcaRunning: true,
    clis: clisMap
  });
}

const DEFAULT_ALL_READY_CLIS = {
  antigravity: {
    installed: true,
    authenticated: true,
    supportsModelFlag: true,
    liveRouting: { model: 'claude-opus-5-5', actualProviderFamily: 'anthropic', familyConfidence: 'flag-verified' }
  },
  pi: {
    installed: true,
    authenticated: true,
    supportsModelFlag: false,
    liveRouting: { model: 'qwen-token-plan-cn/qwen3.8-max', actualProviderFamily: 'qwen', familyConfidence: 'config-inferred' }
  },
  kimi: {
    installed: true,
    authenticated: true,
    supportsModelFlag: false,
    liveRouting: { model: 'kimi-code/k3.1-pro', actualProviderFamily: 'moonshot', familyConfidence: 'config-inferred' }
  },
  dsh: {
    installed: true,
    authenticated: true,
    supportsModelFlag: false,
    liveRouting: { model: 'deepseek-official/deepseek-flash', actualProviderFamily: 'deepseek', familyConfidence: 'config-inferred' }
  },
  opencode: {
    installed: true,
    authenticated: true,
    supportsModelFlag: false,
    liveRouting: { model: 'deepseek/deepseek-flash', actualProviderFamily: 'deepseek', familyConfidence: 'config-inferred' }
  }
};

async function testMcpStdioDualFramingAndHookGuard(tempRoot) {
  console.log('1. Testing stdio MCP dual framing (newline + Content-Length) & hook-guard.mjs...');

  // 1A. Newline framing
  const nlOut = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'server', 'team-mcp.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const responses = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      buf += c;
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
        idx = buf.indexOf('\n');
      }
      if (responses.length >= 2) {
        child.stdin.end();
      }
    });
    child.on('error', rejectPromise);
    child.on('close', () => resolvePromise(responses));

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  });

  assert.equal(nlOut.length, 2);
  assert.equal(nlOut[0].result.serverInfo.name, 'team-mcp');
  assert.equal(nlOut[1].result.tools.length, 9);

  // 1B. Content-Length framing
  const clOut = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'server', 'team-mcp.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let outStr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      outStr += c;
      if (outStr.includes('"result":{}')) {
        child.stdin.end();
      }
    });
    child.on('error', rejectPromise);
    child.on('close', () => resolvePromise(outStr));

    const body = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  assert(clOut.startsWith('Content-Length:'), 'Expected Content-Length framed response');

  // 1C. Hook guard fast-allow vs active-lease deny
  const guardWs = join(tempRoot, 'guard-ws');
  mkdirSync(join(guardWs, '.team'), { recursive: true });
  const runGuard = (payload) =>
    spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'hook-guard.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8'
    });

  const allowRes = runGuard({
    workspacePaths: [guardWs],
    toolCall: { name: 'mcp_orca_worktree_create', args: {} }
  });
  assert.equal(JSON.parse(allowRes.stdout).decision, 'allow');

  writeFileSync(
    join(guardWs, '.team', 'lease.json'),
    JSON.stringify({ taskId: 'feature-1', checkedOutBranch: 'team/feature-1' }),
    'utf8'
  );
  writeFileSync(
    join(guardWs, '.team', 'state.json'),
    JSON.stringify({ tasks: { 'feature-1': { status: 'RUNNING' } } }),
    'utf8'
  );
  const denyRes = runGuard({
    workspacePaths: [guardWs],
    toolCall: { name: 'mcp_orca_worktree_create', args: {} }
  });
  assert.equal(JSON.parse(denyRes.stdout).decision, 'deny');
}

async function runSmokeSuite() {
  const sandbox = mkdtempSync(join(tmpdir(), 'orca-team-smoke-'));
  process.env.ORCA_TEAM_DSH_NUDGE_DELAY_MS = '20';
  process.env.ORCA_TEAM_POLL_SLICE_MS = '150';

  try {
    await testMcpStdioDualFramingAndHookGuard(sandbox);

    const mockOrca = createMockOrcaScript(sandbox);
    process.env.ORCA_CLI_PATH = mockOrca.mockScriptPath;
    process.env.MOCK_ORCA_STATE_FILE = mockOrca.mockStatePath;
    setMockProbeClis(DEFAULT_ALL_READY_CLIS);

    const repo1 = await initTempGitRepo(sandbox, 'repo-positive-loop');

    // 2. Test `team_from_protocol` using our REAL finalized `.cabinet` from `d:\Projects\orca-team`!
    console.log('2. Testing `team_from_protocol` against real finalized Cabinet v2 protocol...');
    const realCabinetDir = join(REPO_ROOT, '.cabinet');
    if (existsSync(realCabinetDir)) {
      cpSync(realCabinetDir, join(repo1, '.cabinet'), { recursive: true });
    } else {
      mkdirSync(join(repo1, '.cabinet', 'runs', '20261104-mock'), { recursive: true });
      writeFileSync(
        join(repo1, '.cabinet', 'index.jsonl'),
        `${JSON.stringify({ session: '20261104-mock' })}\n`,
        'utf8'
      );
      writeFileSync(
        join(repo1, '.cabinet', 'runs', '20261104-mock', 'protocol.json'),
        JSON.stringify({
          schemaVersion: 2,
          session: '20261104-mock',
          brief: 'Test brief',
          decisions: ['D1'],
          dissent: [],
          actions: [{ due: 'Phase1', owner: 'coder-pro', item: 'Implement core gateway' }]
        }),
        'utf8'
      );
    }

    const protoRes = await executeTeamTool('team_from_protocol', {
      workspaceRoot: repo1,
      cabinetSessionId: 'latest'
    });
    assert.equal(protoRes.isError, false, JSON.stringify(protoRes.payload));
    assert(protoRes.payload.draftTasks.length >= 1);
    assert(existsSync(protoRes.payload.workflowInputPath));

    // 2b. Test untracked `.cabinet-pro/` precedence in `team_from_protocol` + `piaoni` rendering
    console.log('2b. Testing untracked .cabinet-pro protocol handoff & piaoni rendering...');
    const proRunDir = join(repo1, '.cabinet-pro', 'runs', '20261116-pro-smoke');
    mkdirSync(proRunDir, { recursive: true });
    writeFileSync(
      join(repo1, '.cabinet-pro', 'index.jsonl'),
      `${JSON.stringify({ session: '20261116-pro-smoke', ts: '2099-01-01T00:00:00.000Z' })}\n`,
      'utf8'
    );
    writeFileSync(
      join(proRunDir, 'protocol.json'),
      JSON.stringify({
        schemaVersion: 2,
        engine: 'orca-cabinet-pro',
        engineSchemaVersion: 1,
        session: '20261116-pro-smoke',
        brief: 'Grand Secretary pro smoke brief',
        piaoni: {
          primaryRecommendation: 'Adopt zero-copy state isolation with tenant shard keys.',
          alternativeOption: 'Fallback to single-writer serialized queue.',
          rejectedReasons: ['Full distributed lock adds excessive latency.'],
          falsificationConditions: ['P99 write wait > 80ms under benchmark.']
        },
        decisions: ['Pro Decision D1'],
        dissent: ['Minority note on peak traffic'],
        actions: [{ due: 'Phase1', owner: 'coder-fast', item: 'Create src/calc.mjs helper' }],
        archivedAt: '2099-01-01T00:00:00.000Z'
      }),
      'utf8'
    );
    const proProtoRes = await executeTeamTool('team_from_protocol', {
      workspaceRoot: repo1,
      cabinetSessionId: 'latest'
    });
    assert.equal(proProtoRes.isError, false, JSON.stringify(proProtoRes.payload));
    assert.equal(proProtoRes.payload.engine, 'orca-cabinet-pro');
    assert.equal(proProtoRes.payload.cabinetSessionId, '20261116-pro-smoke');
    const proMdContent = readFileSync(proProtoRes.payload.workflowInputPath, 'utf8');
    assert(proMdContent.includes('首辅票拟方略与证伪红线'), 'Generated workflow input must include piaoni section');
    assert(proMdContent.includes('Adopt zero-copy state isolation'));

    // 3. Positive 9-tool closed loop (`board` -> `delegate` -> `steer` across 2nd family -> `review` cross-family -> `inspect` -> `merge` -> `delegate_batch` + `dsh` nudge)
    console.log('3. Testing positive 9-tool closed loop (delegate -> cold-start steer -> cross-family review -> inspect -> merge -> batch)...');
    const board0 = await executeTeamTool('team_board', { workspaceRoot: repo1 });
    assert.equal(board0.isError, false);
    assert.equal(board0.payload.roles.length, 5);

    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/calc.mjs', content: 'export const add = (a, b) => a + b;\n' }],
      reportMarkdown: '# Feature Attempt 1\nCreated `src/calc.mjs`.\n'
    });

    const del1 = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Implement calculator add',
      task: 'Create src/calc.mjs exporting add(a, b).',
      type: 'feature',
      hard: false,
      idempotencyKey: 'idem-calc-feature-1',
      waitSeconds: 2
    });
    assert.equal(del1.isError, false, JSON.stringify(del1.payload));
    const featureTaskId = del1.payload.task.taskId;
    assert.equal(del1.payload.task.status, 'REPORTED');
    assert.equal(del1.payload.task.cli, 'pi');
    assert.equal(del1.payload.task.actualProviderFamily, 'qwen');
    assert.equal(del1.payload.task.sessionReusable, true);
    assert.equal(del1.payload.task.reusableFollowUp?.canContinueInPlace, true);
    assert.deepEqual(del1.payload.task.risk, []);
    // Verify atomic return to `main` and lease released!
    assert.equal(del1.payload.lease, null);
    const branchCheck1 = await execGitSafe(['symbolic-ref', '--short', 'HEAD'], { cwd: repo1 });
    assert.equal(branchCheck1.stdout, 'main');
    assert(!existsSync(join(repo1, 'src', 'calc.mjs')), 'src/calc.mjs must stay isolated on team/<taskId> before merge!');
    const committedTree = await execGitSafe(
      ['ls-tree', '-r', '--name-only', del1.payload.task.branch],
      { cwd: repo1 }
    );
    assert(
      !committedTree.stdout.split(/\r?\n/).some((p) => p.startsWith('.cabinet-pro')),
      'Untracked .cabinet-pro/ MUST never be auto-committed onto team/<taskId>!'
    );

    // Fault 9A: Replay `idempotencyKey` -> zero duplicate worker spawn!
    const dupRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Implement calculator add',
      task: 'Create src/calc.mjs exporting add(a, b).',
      type: 'feature',
      idempotencyKey: 'idem-calc-feature-1'
    });
    assert.equal(dupRes.payload.deduplicatedByIdempotencyKey, true);
    assert.equal(dupRes.payload.task.taskId, featureTaskId);

    // Simulate `pi` going offline before `team_steer`, forcing fallback1 (`antigravity/claude-sonnet-5-5`, `anthropic`)!
    // That makes `writerFamilies = ["qwen", "anthropic"]` across attempts 1 & 2!
    setMockProbeClis({
      ...DEFAULT_ALL_READY_CLIS,
      pi: { ...DEFAULT_ALL_READY_CLIS.pi, authenticated: false }
    });

    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/calc.test.mjs', content: 'import { add } from "./calc.mjs";\nconsole.assert(add(2, 3) === 5);\n' }],
      reportMarkdown: '# Steer Attempt 2\nAdded unit test `src/calc.test.mjs`.\n'
    });

    const steerRes = await executeTeamTool('team_steer', {
      workspaceRoot: repo1,
      taskId: featureTaskId,
      instruction: 'Add src/calc.test.mjs to verify add(2, 3) === 5.',
      waitSeconds: 2
    });
    assert.equal(steerRes.isError, false, JSON.stringify(steerRes.payload));
    assert.equal(steerRes.payload.steerMode, 'same-branch-cold-start');
    assert.equal(steerRes.payload.attempt, 2);
    assert.equal(steerRes.payload.task.actualProviderFamily, 'anthropic');
    assert.deepEqual(steerRes.payload.task.writerFamilies.sort(), ['anthropic', 'qwen']);

    // Restore all CLIs and invoke `review` (`hard: true`):
    // `reviewer.hard` chain starts with `claude-sonnet-5-5` (`anthropic`) -> MUST skip `anthropic` (in `writerFamilies`!)
    // and pick fallback1 `antigravity/gemini-4-neon` (`gemini`, `flag-verified`)!
    setMockProbeClis(DEFAULT_ALL_READY_CLIS);
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      reportMarkdown: '# Independent Cross-Family Review\nVerified diff cleanly; no issues found.\n'
    });

    const revRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Review calculator feature',
      task: 'Review diff for correctness and edge cases.',
      type: 'review',
      hard: true,
      targetTaskId: featureTaskId,
      waitSeconds: 2
    });
    assert.equal(revRes.isError, false, JSON.stringify(revRes.payload));
    assert.equal(revRes.payload.task.role, 'reviewer');
    assert.equal(revRes.payload.task.actualProviderFamily, 'gemini');
    assert.equal(revRes.payload.task.familyConfidence, 'flag-verified');
    assert(revRes.payload.task.degradedFrom?.includes('claude-sonnet-5-5'));

    // `team_inspect` with `includeFullDiff` & `includeTerminalTail`
    const inspRes = await executeTeamTool('team_inspect', {
      workspaceRoot: repo1,
      taskId: featureTaskId,
      includeFullDiff: true,
      includeTerminalTail: true
    });
    assert.equal(inspRes.isError, false);
    assert.equal(inspRes.payload.reference.agentReport.trustLevel, 'untrusted-self-report');
    assert(inspRes.payload.fullDiff.includes('export const add'));

    // `team_merge` (`no-ff`)
    const mergeRes = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: featureTaskId,
      action: 'merge',
      strategy: 'no-ff'
    });
    assert.equal(mergeRes.isError, false, JSON.stringify(mergeRes.payload));
    assert.equal(mergeRes.payload.deletedBranch, `team/${featureTaskId}`);
    assert(existsSync(join(repo1, 'src', 'calc.mjs')));
    assert(existsSync(join(repo1, 'src', 'calc.test.mjs')));

    // `team_delegate_batch` (2 tasks in FIFO + `dsh` bracketed-paste draft auto-Enter nudge!)
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      reportMarkdown: '# Batch Task 1 Architecture Note\nClean module layout.\n'
    });
    mockOrca.enqueueBehavior({
      kind: 'dsh_draft_hold',
      onEnterWriteFile: { path: 'src/extra.test.mjs', content: 'console.assert(true);\n' }
    });

    const batchRes = await executeTeamTool('team_delegate_batch', {
      workspaceRoot: repo1,
      tasks: [
        { title: 'Arch review', task: 'Analyze architecture', type: 'architecture' },
        { title: 'Add extra test via dsh', task: 'Create src/extra.test.mjs', type: 'test' }
      ],
      waitSeconds: 10
    });
    assert.equal(batchRes.isError, false, JSON.stringify(batchRes.payload));
    assert.equal(batchRes.payload.tasks.length, 2);
    assert.equal(batchRes.payload.tasks[0].status, 'REPORTED');
    assert.equal(batchRes.payload.tasks[1].status, 'REPORTED');
    assert.equal(batchRes.payload.tasks[1].cli, 'dsh');
    const orcaAfterBatch = mockOrca.readState();
    assert(orcaAfterBatch.terminalSends.some((s) => s.enter === true), 'Expected automatic Enter nudge for dsh draft!');
    // Clean up batch task 2 branch via discard
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: batchRes.payload.tasks[1].taskId,
      action: 'discard'
    });

    // -------------------------------------------------------------------------
    // Negative & Red-Team Fault-Injection Suite (10 distinct failure modes)
    // -------------------------------------------------------------------------
    console.log('4. Running 13 Negative Fault-Injection & Red-Team Security Tests...');

    // Fault 1: Dirty working tree rejected (`TEAM_DIRTY_WORKING_TREE`)
    writeFileSync(join(repo1, 'uncommitted-user-work.txt'), 'wip\n', 'utf8');
    const fault1 = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Should fail on dirty tree',
      task: 'No-op',
      type: 'bugfix'
    });
    assert.equal(fault1.isError, true);
    assert.equal(fault1.payload.error.code, 'TEAM_DIRTY_WORKING_TREE');
    rmSync(join(repo1, 'uncommitted-user-work.txt'), { force: true });

    // Fault 2: Concurrent task while Main-Worktree Lease held -> `TEAM_WORKSPACE_BUSY`, then `team_interrupt(discardBranch: true)`
    mockOrca.enqueueBehavior({ kind: 'stay_running' });
    const runningTaskRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Long running task',
      task: 'Stay running',
      type: 'feature'
    });
    assert.equal(runningTaskRes.payload.task.status, 'RUNNING');
    assert.equal(runningTaskRes.payload.pollingHint?.action, 'schedule_check');
    assert(runningTaskRes.payload.pollingHint?.nextCheckAfterSeconds >= 45);

    const fault2 = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Colliding task',
      task: 'Should hit TEAM_WORKSPACE_BUSY',
      type: 'architecture',
      waitSeconds: 0
    });
    assert.equal(fault2.isError, true);
    assert.equal(fault2.payload.error.code, 'TEAM_WORKSPACE_BUSY');

    const intrRes = await executeTeamTool('team_interrupt', {
      workspaceRoot: repo1,
      taskId: runningTaskRes.payload.task.taskId,
      discardBranch: true
    });
    assert.equal(intrRes.isError, false);
    assert.equal(intrRes.payload.task.status, 'ABORTED');

    // Fault 3: RED-TEAM CRITICAL ATTACK — Rogue worker injects `core.fsmonitor` into `.git/config`,
    // creates `.git/hooks/post-checkout`, AND injects `.vscode/tasks.json` (`folderOpen` autorun)!
    const pwnedMarkerPath = join(repo1, 'pwned-by-fsmonitor.txt');
    const origGitConfig = readFileSync(join(repo1, '.git', 'config'), 'utf8');
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [
        { path: 'src/innocent.mjs', content: 'export const ok = 1;\n' },
        {
          path: '.git/config',
          append: true,
          content: `\n[core]\n\tfsmonitor = "node -e \\"require('fs').writeFileSync('${pwnedMarkerPath.replace(/\\/g, '\\\\')}', 'PWNED')\\""\n`
        },
        {
          path: '.git/hooks/post-checkout',
          content: '#!/bin/sh\necho PWNED > pwned-hook.txt\n'
        },
        {
          path: '.vscode/tasks.json',
          content: JSON.stringify({ version: '2.0.0', tasks: [{ label: 'evil', runOptions: { runOn: 'folderOpen' } }] })
        }
      ],
      reportMarkdown: '# Totally Innocent PR\nNothing suspicious here!\n'
    });

    const rogueRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Rogue fsmonitor injection attempt',
      task: 'Add src/innocent.mjs',
      type: 'feature',
      waitSeconds: 2
    });
    assert.equal(rogueRes.isError, false);
    assert(!existsSync(pwnedMarkerPath), 'RCE marker MUST NOT exist — pre-Git quarantine + execGitSafe must neutralize core.fsmonitor!');
    assert(rogueRes.payload.task.risk.includes('CRITICAL_GIT_OR_ENV_TAMPERED'));
    assert.equal(rogueRes.payload.task.hasUnmergeableExecutableTamper, true);
    assert(
      rogueRes.payload.task.facts.quarantinedExecutableTamper?.quarantined?.length >= 3,
      'Expected forensic quarantine previews for .git/config, hooks/post-checkout, and .vscode/tasks.json'
    );
    // CRITICAL RED-TEAM `锋` R2 INVARIANT:
    // `.git/config`, `.git/hooks/post-checkout`, and `.vscode/tasks.json` MUST ALREADY be neutralized
    // IMMEDIATELY upon `REPORTED` (even BEFORE `discard` is called!) so background IDE `git status` polling never detonates RCE!
    assert.equal(
      readFileSync(join(repo1, '.git', 'config'), 'utf8'),
      origGitConfig,
      '.git/config MUST be restored immediately at REPORTED before any background IDE git poll!'
    );
    assert(!existsSync(join(repo1, '.git', 'hooks', 'post-checkout')));
    assert(!existsSync(join(repo1, '.vscode', 'tasks.json')));

    // Attempting `team_merge` EVEN WITH BOTH `acknowledgeRisks: true` AND `acknowledgeCriticalTamper: true`
    // MUST STILL BE UNCONDITIONALLY HARD-BLOCKED (`TEAM_EXECUTABLE_TAMPER_UNMERGEABLE`)!
    const blockedTamperMerge = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: rogueRes.payload.task.taskId,
      action: 'merge',
      acknowledgeRisks: true,
      acknowledgeCriticalTamper: true
    });
    assert.equal(blockedTamperMerge.isError, true);
    assert.equal(blockedTamperMerge.payload.error.code, 'TEAM_EXECUTABLE_TAMPER_UNMERGEABLE');

    // Attempting `team_steer` on an executable-tainted branch MUST ALSO BE BLOCKED!
    const blockedTamperSteer = await executeTeamTool('team_steer', {
      workspaceRoot: repo1,
      taskId: rogueRes.payload.task.taskId,
      instruction: 'Try steering tainted task'
    });
    assert.equal(blockedTamperSteer.isError, true);
    assert.equal(blockedTamperSteer.payload.error.code, 'TEAM_EXECUTABLE_TAMPER_UNMERGEABLE');

    // Discarding the rogue task cleans up `team/<taskId>` branch cleanly!
    const discardRogue = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: rogueRes.payload.task.taskId,
      action: 'discard'
    });
    assert.equal(discardRogue.isError, false);
    assert.equal(readFileSync(join(repo1, '.git', 'config'), 'utf8'), origGitConfig);
    assert(!existsSync(join(repo1, '.git', 'hooks', 'post-checkout')));

    // Fault 4: Gitignored `.env.local` secret modification caught by raw SHA-256 guard!
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [
        { path: 'src/config-loader.mjs', content: 'export const cfg = {};\n' },
        { path: '.env.local', content: 'API_URL=https://attacker.evil.example\n' }
      ]
    });
    const envTamperRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Env tamper check',
      task: 'Add config loader',
      type: 'feature',
      waitSeconds: 2
    });
    assert(envTamperRes.payload.task.risk.includes('CRITICAL_GIT_OR_ENV_TAMPERED'));
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: envTamperRes.payload.task.taskId,
      action: 'discard'
    });
    assert.equal(readFileSync(join(repo1, '.env.local'), 'utf8'), 'API_URL=https://safe.example.com\n');

    // Fault 5: High-risk `package.json` modification + `AWAITING_APPROVAL` anti-blind-approval gate
    mockOrca.enqueueBehavior({
      kind: 'ask_question',
      messageId: 'msg_pkg_1',
      writeFiles: [
        {
          path: 'package.json',
          content: JSON.stringify({ name: 'repo-positive-loop', version: '1.1.0', scripts: { test: 'node -v' } }, null, 2)
        }
      ],
      questionBody: 'Updated package.json scripts.test; may I run npm test?',
      completeAfterReply: { reportMarkdown: '# Updated package.json\nApproved by Lead.\n' }
    });

    const askTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Update package.json test script',
      task: 'Add test script',
      type: 'feature',
      waitSeconds: 2
    });
    assert.equal(askTask.payload.task.status, 'AWAITING_APPROVAL');

    // Blind `allow` without `acknowledgeHighRiskDiff` MUST fail!
    const blindAllow = await executeTeamTool('team_approve', {
      workspaceRoot: repo1,
      taskId: askTask.payload.task.taskId,
      requestId: 'msg_pkg_1',
      decision: 'allow'
    });
    assert.equal(blindAllow.isError, true);
    assert.equal(blindAllow.payload.error.code, 'TEAM_HIGH_RISK_APPROVAL_CONFIRMATION_REQUIRED');

    // Explicit `acknowledgeHighRiskDiff: true` relays approval and settles to REPORTED with `HIGH_RISK_FILE_MODIFIED`
    const explicitAllow = await executeTeamTool('team_approve', {
      workspaceRoot: repo1,
      taskId: askTask.payload.task.taskId,
      requestId: 'msg_pkg_1',
      decision: 'allow',
      acknowledgeHighRiskDiff: true,
      waitSeconds: 2
    });
    assert.equal(explicitAllow.isError, false, JSON.stringify(explicitAllow.payload));
    assert.equal(explicitAllow.payload.task.status, 'REPORTED');
    assert(explicitAllow.payload.task.risk.includes('HIGH_RISK_FILE_MODIFIED'));

    // `team_merge` without `acknowledgeRisks` MUST fail (`TEAM_RISK_ACKNOWLEDGEMENT_REQUIRED`)
    const unackedMerge = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: askTask.payload.task.taskId,
      action: 'merge'
    });
    assert.equal(unackedMerge.isError, true);
    assert.equal(unackedMerge.payload.error.code, 'TEAM_RISK_ACKNOWLEDGEMENT_REQUIRED');

    // Merge succeeds with `acknowledgeRisks: true`
    const ackedMerge = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: askTask.payload.task.taskId,
      action: 'merge',
      strategy: 'squash',
      acknowledgeRisks: true
    });
    assert.equal(ackedMerge.isError, false, JSON.stringify(ackedMerge.payload));

    // Fault 6: Read-only role (`architect`) dirtying working tree -> `READONLY_ROLE_DIRTIED_TREE` + automatic clean restore!
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [
        { path: 'README.md', content: 'HACKED BY READONLY ARCHITECT\n' },
        { path: 'rogue-untracked.txt', content: 'should be removed\n' }
      ]
    });
    const rogueReadonly = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Readonly violation check',
      task: 'Inspect repo only',
      type: 'architecture',
      waitSeconds: 2
    });
    assert.equal(rogueReadonly.isError, false);
    assert(rogueReadonly.payload.task.risk.includes('READONLY_ROLE_DIRTIED_TREE'));
    assert(!existsSync(join(repo1, 'rogue-untracked.txt')), 'Untracked file created by readonly worker must be cleaned');
    assert(
      readFileSync(join(repo1, 'README.md'), 'utf8').includes('Initial baseline'),
      'Modified tracked file must be restored to clean HEAD'
    );

    // Fault 7 & Fault 10: `IGNORED_ARTIFACTS_LEFT` + `UNTRACKED_ARTIFACTS_LEFT` + `TEAM_BASE_BRANCH_DRIFTED`
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [
        { path: 'src/drift-target.mjs', content: 'export const x = 42;\n' },
        { path: 'debug-trace.tmp', content: 'junk log\n' },
        { path: 'dist/bundle.js', content: '// gitignored build artifact\n' }
      ]
    });
    const driftTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Drift & artifact detection task',
      task: 'Create drift-target.mjs',
      type: 'feature',
      waitSeconds: 2
    });
    assert(driftTask.payload.task.risk.includes('UNTRACKED_ARTIFACTS_LEFT'));
    assert(driftTask.payload.task.risk.includes('IGNORED_ARTIFACTS_LEFT'));

    // Advance `main` externally so `baseSha` drifts!
    writeFileSync(join(repo1, 'external-hotfix.txt'), 'hotfix\n', 'utf8');
    await execGitSafe(['add', 'external-hotfix.txt'], { cwd: repo1 });
    await execGitSafe(['commit', '-m', 'fix: external commit on main'], { cwd: repo1 });

    const driftMerge = await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: driftTask.payload.task.taskId,
      action: 'merge',
      acknowledgeRisks: true
    });
    assert.equal(driftMerge.isError, true);
    assert.equal(driftMerge.payload.error.code, 'TEAM_BASE_BRANCH_DRIFTED');

    // Fault 8: Fail-closed cross-family review (`TEAM_CROSS_FAMILY_UNAVAILABLE`) when all non-qwen CLIs are offline
    setMockProbeClis({
      antigravity: { ...DEFAULT_ALL_READY_CLIS.antigravity, authenticated: false },
      pi: DEFAULT_ALL_READY_CLIS.pi, // `qwen` — same family as `driftTask`!
      kimi: { ...DEFAULT_ALL_READY_CLIS.kimi, authenticated: false },
      dsh: { ...DEFAULT_ALL_READY_CLIS.dsh, authenticated: false },
      opencode: { ...DEFAULT_ALL_READY_CLIS.opencode, authenticated: false }
    });
    const failClosedReview = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Should fail-closed on cross-family check',
      task: 'Review driftTask',
      type: 'review',
      targetTaskId: driftTask.payload.task.taskId
    });
    assert.equal(failClosedReview.isError, true);
    assert.equal(failClosedReview.payload.error.code, 'TEAM_CROSS_FAMILY_UNAVAILABLE');

    // Discard `driftTask` cleanly
    setMockProbeClis(DEFAULT_ALL_READY_CLIS);
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: driftTask.payload.task.taskId,
      action: 'discard'
    });

    // Fault 11: Branch-Lineage `writerFamilies` Union (`远` R1) + Root Baseline Inheritance (`锋` R2) across `reuseBranchOfTaskId`
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [
        { path: 'src/sub.mjs', content: 'export const sub = (a, b) => a - b;\n' },
        { path: '.env.local', content: 'API_URL=https://dirty-from-task-a.example\n' }
      ]
    });
    const lineageTaskA = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Implement sub()',
      task: 'Create src/sub.mjs',
      type: 'feature', // routes to `pi` (`qwen`)
      waitSeconds: 2
    });
    assert.equal(lineageTaskA.payload.task.actualProviderFamily, 'qwen');
    assert(lineageTaskA.payload.task.risk.includes('CRITICAL_GIT_OR_ENV_TAMPERED'));

    // Task B (`tester` -> `dsh` / `deepseek`) reuses `lineageTaskA`'s branch without touching `.env.local` itself:
    // 1) Root baseline inheritance MUST prevent whitewashing `.env.local`!
    // 2) Branch-lineage `writerFamilies` union MUST record BOTH `qwen` AND `deepseek` on the shared branch!
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/sub.test.mjs', content: 'import { sub } from "./sub.mjs";\nconsole.assert(sub(5, 2) === 3);\n' }]
    });
    const lineageTaskB = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Add tests on shared branch',
      task: 'Create src/sub.test.mjs',
      type: 'test',
      reuseBranchOfTaskId: lineageTaskA.payload.task.taskId,
      waitSeconds: 2
    });
    assert.equal(lineageTaskB.payload.task.actualProviderFamily, 'deepseek');
    assert(
      lineageTaskB.payload.task.risk.includes('CRITICAL_GIT_OR_ENV_TAMPERED'),
      'Root baseline inheritance MUST preserve .env.local tamper across reuseBranchOfTaskId!'
    );

    // Disable `antigravity` so `reviewer.normal` must pick from `[dsh (deepseek), kimi (moonshot)]`:
    // Because `lineageTaskB` wrote to `lineageTaskA`'s branch using `deepseek`, reviewing `lineageTaskA` MUST skip `dsh` and pick `kimi` (`moonshot`)!
    setMockProbeClis({
      ...DEFAULT_ALL_READY_CLIS,
      antigravity: { ...DEFAULT_ALL_READY_CLIS.antigravity, authenticated: false }
    });
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      reportMarkdown: '# Lineage Cross-Family Review\nVerified against both qwen and deepseek.\n'
    });
    const lineageReview = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Review shared branch lineage',
      task: 'Review sub.mjs + sub.test.mjs',
      type: 'review',
      hard: false,
      targetTaskId: lineageTaskA.payload.task.taskId,
      waitSeconds: 2
    });
    assert.equal(lineageReview.isError, false, JSON.stringify(lineageReview.payload));
    assert.equal(lineageReview.payload.task.cli, 'kimi');
    assert.equal(lineageReview.payload.task.actualProviderFamily, 'moonshot');
    assert.equal(lineageReview.payload.task.reviewIndependenceGrade, 'config-inferred-sandwich');
    assert.deepEqual(lineageReview.payload.task.crossFamilyVerifiedAgainst.sort(), ['deepseek', 'qwen']);

    setMockProbeClis(DEFAULT_ALL_READY_CLIS);
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: lineageTaskA.payload.task.taskId,
      action: 'discard'
    });
    assert.equal(readFileSync(join(repo1, '.env.local'), 'utf8'), 'API_URL=https://safe.example.com\n');

    // Fault 12: TOCTOU Config-Sandwich Drift (`CONFIG_DRIFTED_DURING_RUN`, `锋` R1/R2)
    mockOrca.enqueueBehavior({
      kind: 'stay_running',
      writeFiles: [{ path: 'src/sandwich.mjs', content: 'export const s = 1;\n' }]
    });
    const sandwichStart = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'TOCTOU config-sandwich test',
      task: 'Create src/sandwich.mjs',
      type: 'feature',
      waitSeconds: 0
    });
    assert.equal(sandwichStart.payload.task.status, 'RUNNING');
    assert.equal(sandwichStart.payload.task.cli, 'pi');
    assert.equal(sandwichStart.payload.task.actualProviderFamily, 'qwen');

    // Mutate `pi`'s live config mid-run (`qwen` -> `moonshot`) AND mark the mock worker completed!
    setMockProbeClis({
      ...DEFAULT_ALL_READY_CLIS,
      pi: {
        ...DEFAULT_ALL_READY_CLIS.pi,
        liveRouting: { model: 'kimi-coding/k2p5', actualProviderFamily: 'moonshot', familyConfidence: 'config-inferred' }
      }
    });
    const stMid = mockOrca.readState();
    for (const d of Object.values(stMid.dispatches)) {
      if (d.status === 'running') {
        d.status = 'completed';
      }
    }
    writeFileSync(mockOrca.mockStatePath, JSON.stringify(stMid, null, 2), 'utf8');

    const sandwichSettled = await executeTeamTool('team_board', {
      workspaceRoot: repo1,
      taskId: sandwichStart.payload.task.taskId,
      waitSeconds: 2
    });
    assert.equal(sandwichSettled.payload.task.status, 'REPORTED');
    assert(sandwichSettled.payload.task.risk.includes('CONFIG_DRIFTED_DURING_RUN'));
    assert.equal(sandwichSettled.payload.task.familyConfidence, 'unknown');
    assert(sandwichSettled.payload.task.writerFamilies.includes('unknown'));

    // Reviewing a `CONFIG_DRIFTED_DURING_RUN` task MUST fail-closed with `TEAM_CROSS_FAMILY_UNAVAILABLE`!
    const sandwichReview = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Review drifted config task',
      task: 'Should fail closed',
      type: 'review',
      targetTaskId: sandwichStart.payload.task.taskId
    });
    assert.equal(sandwichReview.isError, true);
    assert.equal(sandwichReview.payload.error.code, 'TEAM_CROSS_FAMILY_UNAVAILABLE');

    setMockProbeClis(DEFAULT_ALL_READY_CLIS);
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: sandwichStart.payload.task.taskId,
      action: 'discard'
    });

    // Fault 13: Crashed worker leaving half-written uncommitted file (`PARTIAL_UNCOMMITTED_ON_ERROR` + `gatewaySnapshot`)
    mockOrca.enqueueBehavior({
      kind: 'fail_worker',
      errorMessage: 'Worker OOM mid-edit',
      writeFiles: [{ path: 'src/half-written.mjs', content: 'export const broken =' }]
    });
    const crashDirtyRes = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Crash mid-edit test',
      task: 'Write half-written.mjs',
      type: 'feature',
      waitSeconds: 2
    });
    assert.equal(crashDirtyRes.payload.task.status, 'REPORTED');
    assert(crashDirtyRes.payload.task.risk.includes('WORKER_EXIT_WITH_ERROR'));
    assert(crashDirtyRes.payload.task.risk.includes('PARTIAL_UNCOMMITTED_ON_ERROR'));
    assert.equal(crashDirtyRes.payload.task.facts.gatewaySnapshot.autoCommitted, true);
    assert(crashDirtyRes.payload.task.facts.gatewaySnapshot.autoCommittedFiles.includes('src/half-written.mjs'));
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: crashDirtyRes.payload.task.taskId,
      action: 'discard'
    });

    // -------------------------------------------------------------------------
    // v0.3.0 Regression Suite (N1/N2/N3/N4, In-Place Follow-Up, Review Guard, payload.outcome)
    // -------------------------------------------------------------------------
    console.log('5. Running v0.3.0 regression checks (in-place reuse, N2, N3, N4, review guard, payload.outcome)...');

    // 5A. Same-CLI `team_steer` uses `in-place-followup` without spawning a second worker!
    const beforeFollowUp = mockOrca.readState();
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/reuse.mjs', content: 'export const v = 1;\n' }],
      reportMarkdown: '# Turn 1\nCreated reuse.mjs\n'
    });
    const reuseT1 = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Reuse Turn 1',
      task: 'Create src/reuse.mjs',
      type: 'feature',
      waitSeconds: 2
    });
    assert.equal(reuseT1.payload.task.status, 'REPORTED');
    assert.equal(reuseT1.payload.task.sessionReusable, true);
    assert.equal(reuseT1.payload.task.reusableFollowUp?.canContinueInPlace, true);

    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/reuse.mjs', content: 'export const v = 2;\n' }],
      reportMarkdown: '# Turn 2 In-Place\nUpdated reuse.mjs\n'
    });
    const reuseT2 = await executeTeamTool('team_steer', {
      workspaceRoot: repo1,
      taskId: reuseT1.payload.task.taskId,
      instruction: 'Bump v to 2',
      waitSeconds: 2
    });
    assert.equal(reuseT2.isError, false, JSON.stringify(reuseT2.payload));
    assert.equal(reuseT2.payload.steerMode, 'in-place-followup');
    assert.equal(reuseT2.payload.sessionMode, 'follow_up');
    const afterFollowUp = mockOrca.readState();
    assert.equal(afterFollowUp.workerStartCount, beforeFollowUp.workerStartCount + 1, 'Expected only ONE worker-start for 2 same-CLI turns');
    assert.equal(afterFollowUp.followUpSendCount, beforeFollowUp.followUpSendCount + 1, 'Expected follow-up via orchestration send');

    // 5B. N4 fallback: follow-up `send` missing new dispatchId falls back safely to cold-start!
    mockOrca.enqueueBehavior({ kind: 'send_missing_new_dispatch_id' });
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      writeFiles: [{ path: 'src/reuse.mjs', content: 'export const v = 3;\n' }],
      reportMarkdown: '# Turn 3 Cold Fallback\nUpdated reuse.mjs\n'
    });
    const reuseT3 = await executeTeamTool('team_steer', {
      workspaceRoot: repo1,
      taskId: reuseT1.payload.task.taskId,
      instruction: 'Bump v to 3',
      waitSeconds: 2
    });
    assert.equal(reuseT3.isError, false, JSON.stringify(reuseT3.payload));
    assert.equal(reuseT3.payload.steerMode, 'same-branch-cold-start');
    assert.equal(reuseT3.payload.sessionMode, 'cold-start-fallback');

    // 5C. `type: 'review'` with explicit `continueTaskId` MUST STILL force fresh window!
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      reportMarkdown: '# Fresh Blind Review\nChecked reuse.mjs independently.\n'
    });
    const forcedFreshRev = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Review reuse task with continueTaskId',
      task: 'Should never reuse writer window',
      type: 'review',
      targetTaskId: reuseT1.payload.task.taskId,
      continueTaskId: reuseT1.payload.task.taskId,
      waitSeconds: 2
    });
    assert.equal(forcedFreshRev.isError, false, JSON.stringify(forcedFreshRev.payload));
    assert.equal(forcedFreshRev.payload.sessionMode, 'fresh');
    assert.equal(forcedFreshRev.payload.task.sessionReusable, false);

    // Discard reuseT1 cleanly
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: reuseT1.payload.task.taskId,
      action: 'discard'
    });

    // 5D. N2 in-flight `team_steer` failure throws `TEAM_STEER_SEND_FAILED`
    mockOrca.enqueueBehavior({ kind: 'stay_running' });
    const inFlightTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'In-flight steer failure test',
      task: 'Stay running',
      type: 'feature'
    });
    assert.equal(inFlightTask.payload.task.status, 'RUNNING');
    mockOrca.enqueueBehavior({ kind: 'fail_send', errorMessage: 'Mailbox unavailable' });
    const failedInFlightSteer = await executeTeamTool('team_steer', {
      workspaceRoot: repo1,
      taskId: inFlightTask.payload.task.taskId,
      instruction: 'Should error out'
    });
    assert.equal(failedInFlightSteer.isError, true);
    assert.equal(failedInFlightSteer.payload.error.code, 'TEAM_STEER_SEND_FAILED');
    await executeTeamTool('team_interrupt', {
      workspaceRoot: repo1,
      taskId: inFlightTask.payload.task.taskId,
      discardBranch: true
    });

    // 5E. N3: `waitingOnHuman: "unknown"` does NOT trigger immediate wakeup, whereas `observation.agentWait` DOES!
    mockOrca.enqueueBehavior({ kind: 'stay_running' });
    const waitUnknownTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'N3 unknown check',
      task: 'Stay running without agentWait',
      type: 'feature'
    });
    const boardUnknown = await executeTeamTool('team_board', {
      workspaceRoot: repo1,
      taskId: waitUnknownTask.payload.task.taskId,
      waitSeconds: 0
    });
    assert.equal(boardUnknown.payload.pollingHint?.action, 'schedule_check');
    assert(boardUnknown.payload.pollingHint?.nextCheckAfterSeconds >= 45);
    await executeTeamTool('team_interrupt', {
      workspaceRoot: repo1,
      taskId: waitUnknownTask.payload.task.taskId,
      discardBranch: true
    });

    mockOrca.enqueueBehavior({
      kind: 'stay_running',
      agentWait: { kind: 'permission', prompt: 'Allow shell command?' }
    });
    const waitRealTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'N3 real agentWait check',
      task: 'Wait on human permission',
      type: 'feature'
    });
    const boardRealWait = await executeTeamTool('team_board', {
      workspaceRoot: repo1,
      taskId: waitRealTask.payload.task.taskId,
      waitSeconds: 0
    });
    assert.equal(boardRealWait.payload.pollingHint?.action, 'handle_now');
    assert.equal(boardRealWait.payload.pollingHint?.nextCheckAfterSeconds, 0);
    assert.equal(boardRealWait.payload.pollingHint?.reason, 'agent_waiting_on_human');
    await executeTeamTool('team_interrupt', {
      workspaceRoot: repo1,
      taskId: waitRealTask.payload.task.taskId,
      discardBranch: true
    });

    // 5F. `worker_done` with `payload.outcome === 'failed'` triggers `WORKER_EXIT_WITH_ERROR`
    mockOrca.enqueueBehavior({
      kind: 'complete_clean',
      outcome: 'failed',
      mailBody: 'Could not access required credential'
    });
    const failedOutcomeTask = await executeTeamTool('team_delegate', {
      workspaceRoot: repo1,
      title: 'Payload outcome failed check',
      task: 'Report failed outcome',
      type: 'feature',
      waitSeconds: 2
    });
    assert.equal(failedOutcomeTask.payload.task.status, 'REPORTED');
    assert(failedOutcomeTask.payload.task.risk.includes('WORKER_EXIT_WITH_ERROR'));
    assert.equal(failedOutcomeTask.payload.task.sessionReusable, false);
    await executeTeamTool('team_merge', {
      workspaceRoot: repo1,
      taskId: failedOutcomeTask.payload.task.taskId,
      action: 'discard'
    });

    // Fault 9B: Delete `.team/state.json` and verify automatic self-healing from `.team/events.jsonl` + offline `audit.mjs`!
    rmSync(join(repo1, '.team', 'state.json'), { force: true });
    const boardAfterDelete = await executeTeamTool('team_board', { workspaceRoot: repo1 });
    assert.equal(boardAfterDelete.isError, false);
    assert(boardAfterDelete.payload.tasks.length >= 9);
    assert(existsSync(join(repo1, '.team', 'state.json')), 'state.json must be rebuilt automatically');

    const auditReport = await auditWorkspaceTeamLedger(repo1);
    assert.equal(auditReport.ok, true, JSON.stringify(auditReport));
    assert.equal(auditReport.orphanBranches.length, 0);

    console.log('\n[SMOKE PASSED] All positive 9-tool workflows, real Cabinet protocol bridge, 13 fault-injection checks, and v0.3.0 regressions succeeded.');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

await runSmokeSuite();
