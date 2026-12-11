const state = {
  workspaces: [],
  activeWorkspace: '',
  requirements: [],
  activeReqDir: '',
  reqDetail: null,
  activeDocPath: '',
  editorDirty: false,
  currentJobId: null,
  runningTask: null,
  eventSource: null,
  pendingFeedbackTask: null,
  health: null,
  healthError: false,
  isCreatingReq: false,
  reqLoadSeq: 0,
  reqLoadController: null,
  pipeline: null,
  pipelineSource: null,
  pipelineRunId: '',
  pipelineLastSeq: 0,
  pipelineReconnectAttempt: 0,
  pipelineReconnectTimer: null,
  pipelineSeenEvents: new Set(),
  pipelineSeenKeys: [],
  pipelineCatchupUntil: '',
  pipelineStatusSeq: 0,
  restartResumeTimer: null,
  restartResumeDeadline: 0,
  serverInstance: { pid: 0, startedAt: '' },
  restartingWait: null,
  pendingResume: null,
  selfHealLoadedReqDir: '',
  selfHealSnapshots: null,
  taskModelTarget: null,
  fullscreenLog: null,
};

const $ = (id) => document.getElementById(id);

// 与服务端默认值保持一致：DSH_IDLE_TIMEOUT_DEFAULT / DSH_HARD_TIMEOUT_DEFAULT / AGY_TIMEOUT_DEFAULT_MINUTES
const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
const DEFAULT_HARD_TIMEOUT_SECONDS = 1200;
const DEFAULT_AGY_TIMEOUT_MINUTES = 20;
const MAX_SELF_HEAL_REPAIRS = 2;
const RESTART_WAIT_TIMEOUT_MS = 90000;
const RESTART_POLL_INTERVAL_MS = 1000;
const RESTART_PING_TIMEOUT_MS = 2500;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, type = 'info') {
  const box = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function stageBadgeClass(stage) {
  const s = (stage || '').toUpperCase();
  if (s === 'PASSED' || s === 'READY') return 'badge-ready';
  if (s === 'IN_PROGRESS') return 'badge-progress';
  if (s === 'BLOCKED') return 'badge-blocked';
  return 'badge-draft';
}

async function copyText(text, label = '内容') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制${label}到剪贴板`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(`已复制${label}到剪贴板`, 'ok');
  }
}

/* ==================== Health & Workspaces ==================== */

async function loadHealth(refresh = false) {
  try {
    const h = await api(`/api/health${refresh ? '?refresh=1' : ''}`);
    state.health = h;
    state.healthError = false;
    if (h.pid) state.serverInstance = { ...state.serverInstance, pid: Number(h.pid) || 0 };
    const channels = h.channels || h.dsh?.channels || {};
    const channelSummary = Object.entries(channels)
      .map(([name, ch]) => `${name}${ch?.reachable ? '✓' : '·'}`)
      .join(' ');
    const channelTooltip = Object.entries(channels)
      .map(([name, ch]) => `${name}: ${ch?.reachable ? '在线' : '离线'} (${ch?.endpoint || '-'})`)
      .join('\n');
    const dshOk = Boolean(h.dshPath);
    const dshTitle = [h.dshPath || '未找到 dsh.cmd', channelTooltip].filter(Boolean).join('\n');
    const agy = h.agy || {};
    const agyOk = agy.available === true;
    const agyTitle = agyOk ? (agy.binPath || '已定位 agy') : (agy.error || '未检测到 agy');
    $('healthBar').innerHTML = `
      <span id="pillDshHealth" class="pill ${dshOk ? 'pill-ok' : 'pill-warn'} pill-clickable" title="${escapeHtml(dshTitle)}">
        dsh: ${dshOk ? '就绪' : '未定位'}${channelSummary ? ` (${escapeHtml(channelSummary)})` : ''}
      </span>
      <span class="pill ${agyOk ? 'pill-ok' : 'pill-warn'}" title="${escapeHtml(agyTitle)}">
        agy: ${agyOk ? `就绪 (v${escapeHtml(agy.version || '?')})` : '未定位'}
      </span>
    `;
    $('pillDshHealth')?.addEventListener('click', () => {
      openModal('modalProviders');
      void Promise.all([loadProviders({ includeHealth: true }), loadDshChannels()]);
    });
  } catch (err) {
    state.healthError = true;
    state.health = null;
    $('healthBar').innerHTML = `<span class="pill pill-warn">检测失败</span>`;
  }
  updatePipelineButtons();
}

async function pingServer() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESTART_PING_TIMEOUT_MS);
  try {
    const res = await fetch('/api/ping', { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function syncServerInstanceMeta() {
  const meta = await pingServer();
  if (meta?.ok === true) {
    state.serverInstance = {
      pid: Number(meta.pid) || 0,
      startedAt: typeof meta.startedAt === 'string' ? meta.startedAt : '',
    };
  }
  return state.serverInstance;
}

async function loadWorkspaces() {
  const data = await api('/api/workspaces');
  state.workspaces = data.workspaces || [];
  state.activeWorkspace = data.activeWorkspace || (state.workspaces[0]?.path || '');
  const sel = $('workspaceSelect');
  sel.innerHTML = state.workspaces
    .map((w) => `<option value="${escapeHtml(w.path)}" ${w.path === state.activeWorkspace ? 'selected' : ''}>${escapeHtml(w.path)}${w.exists ? '' : ' (不存在)'}</option>`)
    .join('');
  if (state.activeWorkspace) {
    await loadRequirements();
  }
}

async function loadRequirements(keepSelected = true) {
  if (!state.activeWorkspace) return false;
  const seq = ++state.reqLoadSeq;
  if (state.reqLoadController) state.reqLoadController.abort();
  const controller = new AbortController();
  state.reqLoadController = controller;

  if (state.requirements.length === 0) renderReqSkeleton();
  setRefreshLoading(true);

  let data;
  try {
    data = await api(`/api/reqs?workDir=${encodeURIComponent(state.activeWorkspace)}`, { signal: controller.signal });
  } catch (err) {
    if (err.name !== 'AbortError' && seq === state.reqLoadSeq) {
      renderReqListError(`需求列表加载失败：${err.message}`, () => loadRequirements(keepSelected));
    }
    return false;
  } finally {
    if (seq === state.reqLoadSeq) {
      state.reqLoadController = null;
      setRefreshLoading(false);
    }
  }
  if (seq !== state.reqLoadSeq) return false;

  state.requirements = data.requirements || [];
  $('gitBranchLabel').textContent = data.git?.isGitRepo ? `分支：${data.git.branch}` : '非 Git 目录';
  $('sharedPathHint').innerHTML = `共享目录：<code>${escapeHtml(state.activeWorkspace)}\\.workflow\\reqs\\</code>`;
  renderReqList();

  if (keepSelected && state.activeReqDir && state.requirements.some((r) => r.req_dir === state.activeReqDir)) {
    await selectRequirement(state.activeReqDir);
  } else if (!state.requirements.some((r) => r.req_dir === state.activeReqDir)) {
    state.activeReqDir = '';
    state.reqDetail = null;
    $('emptyStage').classList.remove('hidden');
    $('reqWorkbench').classList.add('hidden');
    resetPipelineState();
    updatePipelineButtons();
  }
  return true;
}

function renderReqSkeleton() {
  $('reqList').innerHTML = `
    <div class="req-skeleton"></div>
    <div class="req-skeleton"></div>
    <div class="req-loading-hint"><span class="spinner"></span>正在加载需求看板...</div>
  `;
}

function renderReqListError(message, retry) {
  const listEl = $('reqList');
  listEl.innerHTML = `
    <div class="req-error-box">
      <div class="req-error-title">需求看板加载失败</div>
      <div class="req-error-msg">${escapeHtml(message)}</div>
      <button type="button" class="btn btn-secondary btn-sm" data-retry-reqs>重试</button>
    </div>
  `;
  listEl.querySelector('[data-retry-reqs]').addEventListener('click', retry);
}

function setRefreshLoading(loading) {
  const btn = $('btnRefreshAll');
  btn.disabled = loading;
  btn.classList.toggle('is-loading', loading);
  btn.innerHTML = loading ? '<span class="spinner"></span>刷新中...' : '↻ 刷新';
}

async function installDesktopShortcut() {
  const btn = $('btnInstallShortcut');
  if (btn.disabled) return;
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.innerHTML = '<span class="spinner"></span>创建中...';
  try {
    const res = await api('/api/system/install-shortcut', {
      method: 'POST',
      body: JSON.stringify({ action: 'start' }),
    });
    toast(`已创建桌面快捷方式：${res.shortcutPath}`, 'ok');
  } catch (err) {
    toast(`创建桌面快捷方式失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    btn.innerHTML = originalHtml;
  }
}

function renderReqList() {
  const listEl = $('reqList');
  if (state.requirements.length === 0) {
    listEl.innerHTML = `<div class="empty-hint">当前仓库暂无需求<br/>点击右上角「+ 新建需求」开始</div>`;
    return;
  }
  listEl.innerHTML = state.requirements
    .map((r) => {
      const active = r.req_dir === state.activeReqDir ? 'active' : '';
      const warnTag = r.scope_warn > 0 ? `<span class="badge badge-error">越界 ${r.scope_warn}</span>` : '';
      return `
        <div class="req-item ${active}" data-req="${escapeHtml(r.req_dir)}">
          <div class="req-item-top">
            <span class="req-item-id" title="${escapeHtml(r.req_dir)}">${escapeHtml(r.req_dir)}</span>
            <span class="badge ${stageBadgeClass(r.stage)}">${escapeHtml(r.stage)}</span>
          </div>
          <div class="req-item-title">${escapeHtml(r.title || '（无标题）')}</div>
          <div class="req-item-meta">
            <span>任务 ${escapeHtml(r.tasks || '0/0')}</span>
            <span>尝试 ${r.attempts || 0}</span>
            <span>Tok ${Number(r.tokens || 0).toLocaleString()}</span>
            ${warnTag}
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.req-item').forEach((el) => {
    el.addEventListener('click', () => selectRequirement(el.dataset.req));
  });
}

/* ==================== Requirement Workbench ==================== */

async function selectRequirement(reqDir, options = {}) {
  if (state.editorDirty && !confirm('当前文档有未保存的修改，确定切换吗？')) return;
  exitLogFullscreen({ restoreFocus: false });
  const previousReqDir = state.activeReqDir;
  if (previousReqDir && previousReqDir !== reqDir) {
    $('consoleOutput').innerHTML = '';
    resetPipelineState();
  }
  state.activeReqDir = reqDir;
  state.editorDirty = false;
  renderReqList();

  const detail = await api(`/api/reqs/detail?workDir=${encodeURIComponent(state.activeWorkspace)}&reqDir=${encodeURIComponent(reqDir)}`);
  state.reqDetail = detail;
  applyReqConfigToControls(detail.reqConfig);

  $('emptyStage').classList.add('hidden');
  $('reqWorkbench').classList.remove('hidden');

  renderWorkbenchHeader();
  renderDocTree();
  renderTaskCards();
  renderGitTab();
  await refreshPipelineState();

  // 新建需求成功时直接打开 00-context.md，避免先请求一次 02-prd.md
  const defaultDoc = options.initialDoc
    || (state.activeDocPath && detail.docs.some((d) => d.relPath === state.activeDocPath) ? state.activeDocPath : '02-prd.md');
  await openDoc(defaultDoc);
}

function renderWorkbenchHeader() {
  const d = state.reqDetail;
  const summary = state.requirements.find((r) => r.req_dir === d.reqDir) || {};
  const stage = summary.stage || (d.prdGate.ready ? 'READY' : 'DRAFT');

  $('wbReqDir').textContent = d.reqDir;
  $('wbReqPath').textContent = d.reqRoot;
  $('wbStageBadge').className = `badge ${stageBadgeClass(stage)}`;
  $('wbStageBadge').textContent = `阶段：${stage}`;
  $('wbGateBadge').className = `badge ${d.prdGate.ready ? 'badge-ready' : 'badge-draft'}`;
  $('wbGateBadge').textContent = d.prdGate.ready
    ? `PRD 门禁通过 (${d.prdGate.ac_count} 条 AC)`
    : `PRD 未就绪 (${d.prdGate.status || 'DRAFT'})`;

  const nextStatus = d.prdGate.status === 'READY' ? 'DRAFT' : 'READY';
  $('btnTogglePrd').textContent = nextStatus === 'READY' ? '✅ 标记 PRD 为 READY' : '↩ 退回 PRD 为 DRAFT';

  // Stepper states
  const steps = $('reqStepper').querySelectorAll('.step');
  steps.forEach((el) => el.classList.remove('done', 'current', 'blocked'));
  const hasResearchOrPrd = d.docs.some((doc) => (doc.relPath === '01-research.md' || doc.relPath === '02-prd.md') && doc.exists);
  const prdReady = Boolean(d.prdGate.ready);
  const hasTasksOrRuns = d.tasks.length > 0 || Object.keys(d.sessions || {}).length > 0;
  const verifyPassed = stage === 'PASSED';
  const verifyBlocked = stage === 'BLOCKED';

  if (prdReady) steps[0].classList.add('done'); else if (hasResearchOrPrd) steps[0].classList.add('current');
  if (prdReady) steps[1].classList.add('done'); else steps[1].classList.add('current');
  if (verifyPassed) steps[2].classList.add('done');
  else if (verifyBlocked) steps[2].classList.add('blocked');
  else if (prdReady || hasTasksOrRuns) steps[2].classList.add('current');
  if (verifyPassed) steps[3].classList.add('done');
  else if (verifyBlocked) steps[3].classList.add('blocked');

  // Gate issues banner / 全自动运行禁用原因
  renderGateAlert();
  updatePipelineButtons();
}

/* ==================== Docs Tab ==================== */

function renderDocTree() {
  const d = state.reqDetail;
  const makeNode = (relPath, label, exists = true) => `
    <div class="doc-node ${state.activeDocPath === relPath ? 'active' : ''} ${exists ? '' : 'missing'}" data-path="${escapeHtml(relPath)}">
      <span>${escapeHtml(label)}</span>
      <span>${exists ? '' : '未建'}</span>
    </div>
  `;

  let html = `<div class="doc-group-title">核心交接文档</div>`;
  html += d.docs.map((doc) => makeNode(doc.relPath, doc.relPath, doc.exists)).join('');

  const evidence = d.verifyEvidence;
  if (evidence && Array.isArray(evidence.results)) {
    const statusLabel = evidence.commandsStatus === 'PASSED'
      ? '通过'
      : (evidence.commandsStatus === 'FAILED' ? '失败' : '无命令');
    const items = evidence.results.map((item) => `
    <details class="verify-evidence-item ${item.passed ? 'pass' : 'fail'}">
      <summary>
        <span class="ve-name">${escapeHtml(item.taskId)} · ${escapeHtml(item.name)}</span>
        <span class="ve-code">${item.timedOut ? '超时' : `exit ${escapeHtml(String(item.exitCode))}`}</span>
        <span class="ve-duration">${item.durationMs >= 1000 ? `${(item.durationMs / 1000).toFixed(1)}s` : `${item.durationMs}ms`}</span>
      </summary>
      <div class="ve-cmd">${escapeHtml((item.argv || []).join(' '))}</div>
      ${item.stdoutTail ? `<pre class="ve-log">${escapeHtml(item.stdoutTail)}</pre>` : ''}
      ${item.stderrTail ? `<pre class="ve-log ve-log-err">${escapeHtml(item.stderrTail)}</pre>` : ''}
    </details>
  `).join('');
    html += `<div class="doc-group-title">客观验收证据（${statusLabel}）</div>`;
    html += `<div class="verify-evidence">${items || '<div class="empty-hint" style="padding:6px">本轮未配置 verify 命令</div>'}</div>`;
  }

  html += `<div class="doc-group-title">子任务书 (${d.tasks.length})</div>`;
  if (d.tasks.length === 0) {
    html += `<div class="empty-hint" style="padding:6px">暂无任务书</div>`;
  } else {
    html += d.tasks.map((t) => makeNode(t.relPath, t.taskId + '.md', true)).join('');
  }

  html += `<div class="doc-group-title">执行报告与反馈 (${d.reports.length})</div>`;
  if (d.reports.length === 0) {
    html += `<div class="empty-hint" style="padding:6px">暂无报告</div>`;
  } else {
    html += d.reports.map((r) => makeNode(r.relPath, r.name, true)).join('');
  }

  $('docTree').innerHTML = html;
  $('docTree').querySelectorAll('.doc-node').forEach((el) => {
    el.addEventListener('click', () => openDoc(el.dataset.path));
  });
}

async function openDoc(relPath) {
  if (state.editorDirty && !confirm('当前文档有未保存修改，确定放弃并切换吗？')) return;
  const res = await api(
    `/api/reqs/file?workDir=${encodeURIComponent(state.activeWorkspace)}&reqDir=${encodeURIComponent(state.activeReqDir)}&relPath=${encodeURIComponent(relPath)}`
  );
  state.activeDocPath = relPath;
  state.editorDirty = false;
  $('editorFileName').textContent = relPath;
  $('editorDirtyFlag').classList.add('hidden');
  $('docTextarea').value = res.content || '';
  renderDocTree();
}

async function saveCurrentDoc() {
  if (!state.activeDocPath || !state.activeReqDir) return;
  await api('/api/reqs/file', {
    method: 'PUT',
    body: JSON.stringify({
      workDir: state.activeWorkspace,
      reqDir: state.activeReqDir,
      relPath: state.activeDocPath,
      content: $('docTextarea').value,
    }),
  });
  state.editorDirty = false;
  $('editorDirtyFlag').classList.add('hidden');
  toast(`已保存 ${state.activeDocPath}`, 'ok');
  await loadRequirements(true);
}

async function reloadActiveReqDetail() {
  if (!state.activeWorkspace || !state.activeReqDir) return;
  const workDir = state.activeWorkspace;
  const reqDir = state.activeReqDir;
  const detail = await api(`/api/reqs/detail?workDir=${encodeURIComponent(workDir)}&reqDir=${encodeURIComponent(reqDir)}`);
  if (state.activeWorkspace !== workDir || state.activeReqDir !== reqDir) return;
  state.reqDetail = detail;
  renderWorkbenchHeader();
  renderDocTree();
  renderTaskCards();
  renderGitTab();
}

async function generateSummaryDoc() {
  if (!state.activeWorkspace || !state.activeReqDir || !state.reqDetail) {
    toast('请先选择需求', 'error');
    return;
  }
  const btn = $('btnGenerateSummary');
  if (btn.disabled) return;
  const workDir = state.activeWorkspace;
  const reqDir = state.activeReqDir;
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.innerHTML = '<span class="spinner"></span>生成中...';
  try {
    const res = await api('/api/reqs/generate-summary', {
      method: 'POST',
      body: JSON.stringify({ workDir, reqDir }),
    });
    if (state.activeWorkspace !== workDir || state.activeReqDir !== reqDir) return;
    toast(`已生成 ${res.file}`, 'ok');
    await reloadActiveReqDetail();
  } catch (err) {
    toast(`生成完成说明失败：${err.message}`, 'error');
    return;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    btn.innerHTML = originalHtml;
  }
  await openDoc('05-summary.md').catch((err) => toast(`打开 05-summary.md 失败：${err.message}`, 'error'));
}

/* ==================== Tasks & dsh Runner Tab ==================== */

function taskStatusBadge(s, liveState, isManualRunning = false) {
  if (isManualRunning || liveState?.status === 'running') {
    return { cls: 'badge-running', text: '运行中' };
  }
  if (liveState?.status === 'passed') return { cls: 'badge-ok', text: '通过' };
  if (liveState?.status === 'failed') return { cls: 'badge-error', text: '失败' };
  if (liveState?.status === 'skipped') {
    return s ? taskStatusBadge(s) : { cls: 'badge-ok', text: '已跳过' };
  }
  if (!s) return { cls: 'badge-draft', text: '待执行' };
  if (s.ok && s.wrapup_succeeded) return { cls: 'badge-ok', text: '收尾通过' };
  if (s.ok) return { cls: 'badge-ok', text: '通过' };
  if (s.timed_out && s.timeout_kind === 'idle') return { cls: 'badge-blocked', text: '空闲超时' };
  if (s.timed_out && s.timeout_kind === 'hard') return { cls: 'badge-blocked', text: '硬超时' };
  if (s.timed_out) return { cls: 'badge-blocked', text: '超时' };
  return { cls: 'badge-error', text: '失败' };
}

const REPORT_SOURCE_LABELS = {
  agent: 'Agent报告',
  wrapup: '自动收尾',
  fallback: '兜底报告',
  missing: '无报告',
};

function renderTaskCards() {
  const d = state.reqDetail;
  const container = $('taskCards');
  if (!d.tasks.length) {
    if ($('taskCardsSummary')) $('taskCardsSummary').textContent = '0 个任务';
    container.innerHTML = `<div class="empty-hint">暂无子任务书。可点击「复制触发口令」让 agy 自动拆解，或点击上方「+ 新建任务书」手动创建。</div>`;
    return;
  }
  const passedCount = d.tasks.filter((t) => d.sessions?.[t.taskId]?.ok).length;
  if ($('taskCardsSummary')) $('taskCardsSummary').textContent = `${d.tasks.length} 个任务 · ${passedCount} 通过`;

  const pipelineRunning = (state.pipeline?.status === 'running' || state.pipeline?.status === 'RESTARTING')
    && (state.pipeline.reqDir || state.activeReqDir) === state.activeReqDir;
  const modelLocked = pipelineConfigLocked();

  container.innerHTML = d.tasks
    .map((t) => {
      const s = d.sessions?.[t.taskId] || null;
      const isManualRunning = Boolean(
        state.currentJobId
        && state.runningTask?.reqDir === state.activeReqDir
        && state.runningTask?.taskId === t.taskId
      );
      const liveState = pipelineRunning ? state.pipeline?.taskStates?.[t.taskId] || null : null;
      const badge = taskStatusBadge(s, liveState, isManualRunning);
      const badgeHtml = `<span class="badge ${badge.cls}">${badge.text}</span>`;
      const reportSource = s?.report_source
        ? `<span class="badge badge-report">${escapeHtml(REPORT_SOURCE_LABELS[s.report_source] || s.report_source)}</span>`
        : '';
      const effective = t.effectiveDsh || {};
      const provider = effective.provider || 'compc';
      const model = effective.model || '-';
      const effort = effective.dshEffort ? ` · effort ${escapeHtml(effective.dshEffort)}` : '';
      const repairCount = Number(s?.consecutive_repair_count) || 0;
      const repairExhausted = s?.repair_exhausted === true;
      const failureCategory = s?.last_failure_category || '';
      const healBadge = repairExhausted
        ? `<span class="badge badge-heal-exhausted">⚠ 自愈已熔断 (${MAX_SELF_HEAL_REPAIRS}/${MAX_SELF_HEAL_REPAIRS})</span>`
        : repairCount > 0
          ? `<span class="badge badge-heal">自愈: ${Math.min(repairCount, MAX_SELF_HEAL_REPAIRS)}/${MAX_SELF_HEAL_REPAIRS}</span>`
          : '';
      const healNotice = failureCategory
        ? `<div class="task-heal ${repairExhausted ? 'is-exhausted' : ''}">${repairExhausted ? '⚠ 自愈已熔断' : '自愈诊断'} · 最近失败分类: ${escapeHtml(failureCategory)}</div>`
        : '';

      const sessId = s?.session_id || '';
      const tokens = s?.cumulative_total_tokens ? Number(s.cumulative_total_tokens).toLocaleString() : '0';
      const attempts = s?.attempts || 0;
      const changed = Array.isArray(s?.changed_files) ? s.changed_files : [];
      const oos = Array.isArray(s?.out_of_scope_files) ? s.out_of_scope_files : [];

      return `
        <div class="task-card">
          <div class="task-card-top">
            <span class="task-id">${escapeHtml(t.taskId)}</span>
            <span class="task-badges">${badgeHtml}${reportSource}${healBadge}</span>
          </div>
          <div class="task-meta">
            <span>尝试: ${escapeHtml(attempts)}</span>
            <span>Token: ${tokens}</span>
            <span>最近运行: ${escapeHtml(s?.provider || '-')}</span>
          </div>
          <div class="task-model">
            <span class="task-model-label">生效模型</span>
            <span class="task-model-value">${escapeHtml(provider)} / ${escapeHtml(model)}${effort}</span>
            <span class="badge ${effective.overridden === true ? 'badge-override' : 'badge-inherit'}">${effective.overridden === true ? '子任务覆盖' : '继承需求默认'}</span>
          </div>
          ${healNotice}
          ${sessId ? `<div class="task-files">Session: ${escapeHtml(sessId)}</div>` : ''}
          ${changed.length ? `<div class="task-files">改动: ${escapeHtml(changed.join(', '))}</div>` : ''}
          ${oos.length ? `<div class="task-warn">⚠ 越界文件告警: ${escapeHtml(oos.join(', '))}</div>` : ''}
          <div class="task-actions">
            <button class="btn btn-primary btn-sm" data-act="run-fresh" data-task="${escapeHtml(t.taskId)}">▶ ${attempts ? '新会话重跑' : '首次执行'}</button>
            ${sessId ? `<button class="btn btn-secondary btn-sm" data-act="run-resume" data-task="${escapeHtml(t.taskId)}" data-session="${escapeHtml(sessId)}">🔁 返工续接</button>` : ''}
            <button class="btn btn-ghost btn-sm" data-act="config-task-model" data-task="${escapeHtml(t.taskId)}" ${modelLocked ? 'disabled title="流水线运行或重启恢复中，暂不可修改子任务模型"' : ''}>⚙ 模型</button>
            <button class="btn btn-ghost btn-sm" data-act="edit-task" data-path="${escapeHtml(t.relPath)}">编辑任务书</button>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.act;
      if (act === 'edit-task') {
        switchTab('docs');
        openDoc(btn.dataset.path);
      } else if (act === 'run-fresh') {
        dispatchDshJob(btn.dataset.task, '', '');
      } else if (act === 'run-resume') {
        state.pendingFeedbackTask = { taskId: btn.dataset.task, sessionId: btn.dataset.session };
        $('feedbackModalTitle').textContent = `${btn.dataset.task} 第 1 轮返工（续接 ${btn.dataset.session.slice(0, 18)}...）`;
        $('inputFeedbackText').value = '';
        openModal('modalFeedback');
      } else if (act === 'config-task-model') {
        openTaskModelModal(btn.dataset.task);
      }
    });
  });
}

const LOG_SOURCE_META = {
  agy: { label: 'agy', cls: 'src-agy' },
  dsh: { label: 'dsh', cls: 'src-dsh' },
  pipeline: { label: 'pipeline', cls: 'src-pipeline' },
};

const LOG_LEVELS = ['muted', 'info', 'tool', 'text', 'success', 'error', 'warn'];

// 新增事件即便服务端未带 level（或带未知 level）也能正确高亮
const LOG_EVENT_LEVELS = {
  resume_retry: 'warn',
  agy_retry: 'warn',
  agy_artifact_recovered: 'warn',
  summary_error: 'warn',
  summary_generated: 'success',
  self_heal_diagnose: 'warn',
  self_heal_timeout_resume: 'warn',
  self_heal_repair_start: 'info',
  self_heal_repair_done: 'info',
  self_heal_exhausted: 'error',
  service_restarting: 'warn',
};

function appendLogLine(ev) {
  const out = $('consoleOutput');
  const div = document.createElement('div');
  const level = LOG_LEVELS.includes(ev.level) ? ev.level : (LOG_EVENT_LEVELS[ev.kind] || 'muted');
  div.className = `log-line ${level}`;
  const timeStr = ev.ts ? ev.ts.slice(11, 19) : '';
  const source = LOG_SOURCE_META[ev.source] || LOG_SOURCE_META.pipeline;
  const sourceEl = document.createElement('span');
  sourceEl.className = `log-source ${source.cls}`;
  sourceEl.textContent = `[${source.label}]`;
  const textEl = document.createElement('span');
  textEl.className = 'log-text';
  textEl.textContent = ev.text || '';
  div.append(`[${timeStr}] `, sourceEl, ' ', textEl);
  out.appendChild(div);
  while (out.childElementCount > 2000) out.firstElementChild.remove();
  out.scrollTop = out.scrollHeight;
}

function readIntInput(id, fallback, min, max) {
  const raw = Number($(id).value);
  const normalized = Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  const value = Math.min(max, Math.max(min, normalized));
  $(id).value = String(value);
  return value;
}

/* ==================== Req Config (agy / dsh models & efforts) ==================== */

function resolveProviderValue(selectId, customInputId) {
  const selected = $(selectId).value;
  if (selected !== '__custom__') return selected;
  return $(customInputId).value.trim();
}

function applyProviderControl(selectId, customInputId, value, defaultValue) {
  const select = $(selectId);
  const custom = $(customInputId);
  const provider = typeof value === 'string' ? value.trim() : '';
  if (!provider) {
    select.value = defaultValue || '';
    custom.value = '';
    custom.classList.add('hidden');
    return;
  }
  if (Array.from(select.options).some((o) => o.value === provider && o.value !== '__custom__')) {
    select.value = provider;
    custom.value = '';
    custom.classList.add('hidden');
    return;
  }
  select.value = '__custom__';
  custom.value = provider;
  custom.classList.remove('hidden');
}

/* ---- 通道 → 支持模型下拉选择（来自 /api/dsh/models） ---- */
const DSH_MODEL_FIELDS = [
  { provider: ['runProvider', 'runProviderCustom'], select: 'runDshModel', custom: 'runDshModelCustom', defaultProvider: 'compc', emptyLabel: '跟随通道默认' },
  { provider: ['inputNewDshProvider', 'inputNewDshProviderCustom'], select: 'inputNewDshModel', custom: 'inputNewDshModelCustom', defaultProvider: 'compc', emptyLabel: '跟随通道默认' },
  { provider: ['inputTaskDshProvider', 'inputTaskDshProviderCustom'], select: 'inputTaskDshModel', custom: 'inputTaskDshModelCustom', defaultProvider: 'compc', emptyLabel: '继承需求默认' },
  { provider: ['editTaskDshProvider', 'editTaskDshProviderCustom'], select: 'editTaskDshModel', custom: 'editTaskDshModelCustom', defaultProvider: 'compc', emptyLabel: '继承需求默认' },
];

function resolveModelControl(selectId, customInputId) {
  const select = $(selectId);
  if (!select) return '';
  if (select.value !== '__custom__') return select.value.trim();
  return $(customInputId)?.value?.trim() || '';
}

function applyModelControl(selectId, customInputId, value) {
  const select = $(selectId);
  const custom = $(customInputId);
  if (!select) return;
  const model = typeof value === 'string' ? value.trim() : '';
  if (!model) {
    select.value = '';
    if (custom) { custom.value = ''; custom.classList.add('hidden'); }
    return;
  }
  if (Array.from(select.options).some((o) => o.value === model && o.value !== '__custom__')) {
    select.value = model;
    if (custom) { custom.value = ''; custom.classList.add('hidden'); }
    return;
  }
  select.value = '__custom__';
  if (custom) { custom.value = model; custom.classList.remove('hidden'); }
}

function refreshDshModelListForInput(selectId) {
  const field = DSH_MODEL_FIELDS.find((item) => item.select === selectId);
  if (field) refreshDshModelList(field);
}

function refreshDshModelList(field) {
  const select = $(field.select);
  const custom = $(field.custom);
  if (!select) return;
  const currentVal = resolveModelControl(field.select, field.custom);
  const providers = state.dshModels?.providers || {};
  const name = resolveProviderValue(...field.provider) || field.defaultProvider;
  const models = providers[name]?.models || [];
  select.innerHTML = [
    `<option value="">${escapeHtml(field.emptyLabel || '跟随通道默认')}</option>`,
    ...models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`),
    '<option value="__custom__">自定义模型...</option>',
  ].join('');
  applyModelControl(field.select, field.custom, currentVal);
  const info = providers[name] || {};
  const reasons = { missing_api_key: '未设置 API Key', auth_rejected: 'API Key 被拒绝', unreachable: '通道不可达' };
  const warn = info.remoteError ? `（未能从通道拉取完整列表：${reasons[info.remoteError.replace(/\(.*/, '')] || info.remoteError}）` : '';
  select.title = models.length ? `${name} 可用模型：${models.join('、')}${warn}` : warn;
  if (custom && select.value !== '__custom__') custom.classList.add('hidden');
}

function refreshAllDshModelLists() {
  DSH_MODEL_FIELDS.forEach(refreshDshModelList);
}

function syncProviderOptions() {
  const providers = Object.keys(state.dshModels?.providers || {});
  ['runProvider', 'inputNewDshProvider', 'inputTaskDshProvider', 'editTaskDshProvider'].forEach((id) => {
    const select = $(id);
    if (!select) return;
    const custom = Array.from(select.options).find((o) => o.value === '__custom__');
    providers.forEach((p) => {
      if (Array.from(select.options).some((o) => o.value === p)) return;
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p;
      select.insertBefore(opt, custom || null);
    });
  });
}

async function loadDshModels(refresh = false) {
  try {
    state.dshModels = await api(`/api/dsh/models${refresh ? '?refresh=1' : ''}`);
    syncProviderOptions();
  } catch {
    state.dshModels = null;
  }
  refreshAllDshModelLists();
}

function bindDshModelInputs() {
  DSH_MODEL_FIELDS.forEach((field) => {
    const select = $(field.select);
    const custom = $(field.custom);
    select?.addEventListener('change', () => {
      const isCustom = select.value === '__custom__';
      custom?.classList.toggle('hidden', !isCustom);
      if (isCustom) custom?.focus();
      if (field.select === 'runDshModel') updateRunnerConfigSummary();
    });
    custom?.addEventListener('input', () => {
      if (field.select === 'runDshModel') updateRunnerConfigSummary();
    });
    field.provider.forEach((id) => $(id)?.addEventListener(id === field.provider[0] ? 'change' : 'input', () => {
      refreshDshModelList(field);
      if (field.select === 'runDshModel') updateRunnerConfigSummary();
    }));
  });
}

function readWorkbenchReqConfig() {
  const saved = state.reqDetail?.reqConfig || {};
  return {
    agyModel: $('runAgyModel').value.trim(),
    agyEffort: $('runAgyEffort').value,
    dshProvider: resolveProviderValue('runProvider', 'runProviderCustom'),
    dshModel: resolveModelControl('runDshModel', 'runDshModelCustom'),
    dshEffort: $('runDshEffort').value,
    dshIdleTimeoutSeconds: readIntInput('runIdleTimeout', DEFAULT_IDLE_TIMEOUT_SECONDS, 60, 1800),
    dshHardTimeoutSeconds: readIntInput('runHardTimeout', DEFAULT_HARD_TIMEOUT_SECONDS, 120, 5400),
    agyTimeoutMinutes: readIntInput('runAgyTimeoutMinutes', DEFAULT_AGY_TIMEOUT_MINUTES, 1, 120),
    // 没有对应输入框的老字段原样回传，避免保存默认配置时把它们清空
    dshMaxResumeRetries: saved.dshMaxResumeRetries ?? null,
    agyMaxRetries: saved.agyMaxRetries ?? null,
    autoSelfHeal: $('runAutoSelfHeal').checked,
    taskOverrides: saved.taskOverrides && typeof saved.taskOverrides === 'object' && !Array.isArray(saved.taskOverrides)
      ? saved.taskOverrides
      : {},
    maxParallelTasks: Math.min(4, Math.max(1, Number($('runMaxParallelTasks')?.value) || 1)),
    stages: (() => {
      const stages = {};
      const planP = $('runStagePlanningProvider')?.value?.trim();
      const verifyP = $('runStageVerifyProvider')?.value?.trim();
      if (planP) stages.planning = { provider: planP };
      if (verifyP) stages.verify = { provider: verifyP };
      return stages;
    })(),
  };
}

function applyReqConfigToControls(reqConfig) {
  const cfg = reqConfig && typeof reqConfig === 'object' ? reqConfig : {};
  $('runAgyModel').value = cfg.agyModel || '';
  $('runAgyEffort').value = cfg.agyEffort || '';
  applyProviderControl('runProvider', 'runProviderCustom', cfg.dshProvider || '', 'compc');
  refreshDshModelListForInput('runDshModel');
  applyModelControl('runDshModel', 'runDshModelCustom', cfg.dshModel || '');
  $('runDshEffort').value = cfg.dshEffort || '';
  $('runIdleTimeout').value = String(cfg.dshIdleTimeoutSeconds || DEFAULT_IDLE_TIMEOUT_SECONDS);
  $('runHardTimeout').value = String(cfg.dshHardTimeoutSeconds || DEFAULT_HARD_TIMEOUT_SECONDS);
  $('runAgyTimeoutMinutes').value = String(cfg.agyTimeoutMinutes || DEFAULT_AGY_TIMEOUT_MINUTES);
  $('runAutoSelfHeal').checked = cfg.autoSelfHeal !== false;
  if ($('runMaxParallelTasks')) $('runMaxParallelTasks').value = String(cfg.maxParallelTasks || 1);
  if ($('runStagePlanningProvider')) $('runStagePlanningProvider').value = cfg.stages?.planning?.provider || '';
  if ($('runStageVerifyProvider')) $('runStageVerifyProvider').value = cfg.stages?.verify?.provider || '';
  updateRunnerConfigSummary();
}

async function saveReqConfig() {
  if (!state.activeWorkspace || !state.activeReqDir || !state.reqDetail) {
    toast('请先选择需求', 'error');
    return;
  }
  const reqDir = state.activeReqDir;
  const config = readWorkbenchReqConfig();
  if (config.dshHardTimeoutSeconds < config.dshIdleTimeoutSeconds) {
    toast(`硬上限超时（${config.dshHardTimeoutSeconds}s）必须大于或等于空闲超时（${config.dshIdleTimeoutSeconds}s）`, 'error');
    return;
  }
  const btn = $('btnSaveReqConfig');
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.innerHTML = '<span class="spinner"></span>保存中...';
  try {
    const res = await api('/api/reqs/config', {
      method: 'PUT',
      body: JSON.stringify({
        workDir: state.activeWorkspace,
        reqDir,
        advancedConfig: config,
      }),
    });
    if (state.reqDetail && state.activeReqDir === reqDir) {
      state.reqDetail.reqConfig = res.reqConfig;
      renderTaskCards();
    }
    toast('默认配置已保存', 'ok');
  } catch (err) {
    toast(`保存配置失败：${err.message}`, 'error');
  } finally {
    btn.classList.remove('is-loading');
    btn.innerHTML = originalHtml;
    updatePipelineButtons();
  }
}

function resetNewTaskModelFields() {
  $('newTaskModelDetails').open = false;
  applyProviderControl('inputTaskDshProvider', 'inputTaskDshProviderCustom', '', '');
  applyModelControl('inputTaskDshModel', 'inputTaskDshModelCustom', '');
  $('inputTaskDshEffort').value = '';
  refreshDshModelListForInput('inputTaskDshModel');
}

async function openTaskModelModal(taskId) {
  if (pipelineConfigLocked()) {
    toast('流水线运行或重启恢复中，暂不可修改子任务模型配置', 'error');
    return;
  }
  const detail = state.reqDetail;
  const task = detail?.tasks?.find((item) => item.taskId === taskId);
  if (!detail || !task) {
    toast('未找到该子任务', 'error');
    return;
  }
  const reqDir = state.activeReqDir;
  const override = detail.reqConfig?.taskOverrides?.[taskId] || {};
  const reqConfig = detail.reqConfig || {};
  state.taskModelTarget = { taskId, reqDir };
  $('taskModelModalTitle').textContent = `${taskId} 子任务模型配置`;
  $('taskModelDefaultHint').textContent = `需求默认通道：${reqConfig.dshProvider || 'compc'}；模型：${reqConfig.dshModel || '跟随通道默认'}；思考等级：${reqConfig.dshEffort || '未指定'}。留空表示继承需求默认。`;
  applyProviderControl('editTaskDshProvider', 'editTaskDshProviderCustom', override.dshProvider || '', '');
  refreshDshModelListForInput('editTaskDshModel');
  applyModelControl('editTaskDshModel', 'editTaskDshModelCustom', override.dshModel || '');
  $('editTaskDshEffort').value = override.dshEffort || '';
  refreshDshModelListForInput('editTaskDshModel');
  updateTaskModelModalState();
  openModal('modalTaskModel');
}

function updateTaskModelModalState() {
  const locked = pipelineConfigLocked();
  $('taskModelRuntimeHint').classList.toggle('hidden', !locked);
  $('btnSaveTaskModel').disabled = locked;
  $('btnClearTaskModel').disabled = locked;
}

async function saveTaskModelOverride(clear = false) {
  const target = state.taskModelTarget;
  if (!target) return;
  if (pipelineConfigLocked()) {
    toast('流水线运行或重启恢复中，暂不可修改子任务模型配置', 'error');
    updateTaskModelModalState();
    return;
  }
  const provider = clear ? '' : resolveProviderValue('editTaskDshProvider', 'editTaskDshProviderCustom');
  const model = clear ? '' : resolveModelControl('editTaskDshModel', 'editTaskDshModelCustom');
  const dshEffort = clear ? '' : $('editTaskDshEffort').value;
  if (!clear && !provider && !model && !dshEffort) {
    toast('请至少填写一项覆盖；如需恢复继承，请点击「清空覆盖」', 'error');
    return;
  }
  const saveBtn = $('btnSaveTaskModel');
  const clearBtn = $('btnClearTaskModel');
  saveBtn.disabled = true;
  clearBtn.disabled = true;
  try {
    const res = await api('/api/reqs/task-config', {
      method: 'PUT',
      body: JSON.stringify({
        workDir: state.activeWorkspace,
        reqDir: target.reqDir,
        taskId: target.taskId,
        dshProvider: provider,
        dshModel: model,
        dshEffort,
      }),
    });
    if (state.reqDetail && state.activeReqDir === target.reqDir) {
      state.reqDetail.reqConfig = res.reqConfig;
      const task = state.reqDetail.tasks?.find((item) => item.taskId === target.taskId);
      if (task && res.effectiveDsh) task.effectiveDsh = res.effectiveDsh;
      renderTaskCards();
    }
    state.taskModelTarget = null;
    closeModal('modalTaskModel');
    toast(clear ? `${target.taskId} 已恢复继承需求默认` : `${target.taskId} 子任务模型配置已保存`, 'ok');
  } catch (err) {
    toast(`保存子任务模型配置失败：${err.message}`, 'error');
    updateTaskModelModalState();
  }
}

async function dispatchDshJob(taskId, sessionId, feedback) {
  if (state.currentJobId) {
    toast('已有任务正在运行，请等待完成或先强制中止', 'error');
    return;
  }
  if (pipelineConfigLocked()) {
    toast('流水线运行或重启恢复中，请等待结束后再手动派发', 'error');
    return;
  }
  const task = state.reqDetail?.tasks?.find((item) => item.taskId === taskId);
  const rawOverride = state.reqDetail?.reqConfig?.taskOverrides?.[taskId];
  const taskOverride = rawOverride && typeof rawOverride === 'object' && !Array.isArray(rawOverride) ? rawOverride : {};
  // 任务书要求以 reqConfig.taskOverrides[taskId] 为准；effectiveDsh 仅作为兜底，
  // 避免本地详情短暂滞后时把顶部需求级默认值提到覆盖之上。
  const useOverride = ['dshProvider', 'dshModel', 'dshEffort']
    .some((key) => typeof taskOverride[key] === 'string' && taskOverride[key].trim())
    || task?.effectiveDsh?.overridden === true;
  const provider = useOverride ? (taskOverride.dshProvider || undefined) : resolveProviderValue('runProvider', 'runProviderCustom');
  const model = useOverride ? (taskOverride.dshModel || undefined) : resolveModelControl('runDshModel', 'runDshModelCustom');
  const dshEffort = useOverride ? (taskOverride.dshEffort || undefined) : $('runDshEffort').value;
  const displayProvider = useOverride
    ? (taskOverride.dshProvider || task?.effectiveDsh?.provider || 'compc')
    : (provider || 'compc');
  const permissionMode = $('runPermission').value;
  const idleTimeoutSeconds = readIntInput('runIdleTimeout', DEFAULT_IDLE_TIMEOUT_SECONDS, 60, 1800);
  const hardTimeoutSeconds = readIntInput('runHardTimeout', DEFAULT_HARD_TIMEOUT_SECONDS, 120, 5400);
  if (hardTimeoutSeconds < idleTimeoutSeconds) {
    toast('硬上限超时必须大于或等于空闲超时', 'error');
    return;
  }

  $('consoleOutput').innerHTML = '';
  $('consoleJobMeta').textContent = `运行中: ${taskId} (${displayProvider})`;
  $('btnKillJob').classList.remove('hidden');

  try {
    const res = await api('/api/jobs/run-dsh', {
      method: 'POST',
      body: JSON.stringify({
        workDir: state.activeWorkspace,
        reqDir: state.activeReqDir,
        taskId,
        sessionId,
        feedback,
        provider,
        model,
        dshEffort,
        permissionMode,
        approvalPolicy: 'never',
        idleTimeoutSeconds,
        hardTimeoutSeconds,
        autoSelfHeal: $('runAutoSelfHeal').checked,
        maxParallelTasks: Math.min(4, Math.max(1, Number($('runMaxParallelTasks')?.value) || 1)),
      }),
    });
    state.currentJobId = res.jobId;
    state.runningTask = { reqDir: state.activeReqDir, taskId };
    renderTaskCards();
    attachJobStream(res.jobId, taskId);
  } catch (err) {
    state.runningTask = null;
    $('consoleJobMeta').textContent = '启动失败';
    $('btnKillJob').classList.add('hidden');
    appendLogLine({ ts: new Date().toISOString(), source: 'dsh', level: 'error', text: err.message });
    toast(err.message, 'error');
  }
}

function attachJobStream(jobId, taskId) {
  if (state.eventSource) {
    state.eventSource.close();
  }
  const es = new EventSource(`/api/jobs/stream?jobId=${encodeURIComponent(jobId)}`);
  state.eventSource = es;

  es.onmessage = async (msg) => {
    try {
      const ev = JSON.parse(msg.data);
      appendLogLine(ev);
      if (ev.kind === 'service_restarting') {
        enterServiceRestartWait({
          source: 'job',
          taskId,
          reqDir: state.runningTask?.reqDir || state.activeReqDir,
        });
        return;
      }
      if (ev.kind === 'done') {
        es.close();
        state.eventSource = null;
        state.currentJobId = null;
        state.runningTask = null;
        $('btnKillJob').classList.add('hidden');
        $('consoleJobMeta').textContent = ev.result?.ok ? `完成: ${taskId}` : `失败: ${taskId}`;
        toast(ev.result?.ok ? `${taskId} 执行完成` : `${taskId} 执行失败`, ev.result?.ok ? 'ok' : 'error');
        renderTaskCards();
        await loadRequirements(true);
      }
    } catch { /* ignore */ }
  };

  es.onerror = () => {
    es.close();
    state.eventSource = null;
    if (state.restartingWait) {
      enterServiceRestartWait({
        source: 'job',
        taskId,
        reqDir: state.runningTask?.reqDir || state.activeReqDir,
      });
      return;
    }
    if (state.currentJobId === jobId) {
      state.currentJobId = null;
      state.runningTask = null;
      $('btnKillJob').classList.add('hidden');
      $('consoleJobMeta').textContent = '连接已结束';
      renderTaskCards();
    }
  };
}

/* ==================== 全自动流水线 ==================== */

const PIPELINE_MODE_LABELS = {
  full: '全流程自动',
  plan_only: '仅规划拆解',
  tasks_only: '仅执行子任务',
  verify_only: '仅独立验收',
  resume: '断点续跑',
};

const PIPELINE_STATUS_LABELS = {
  PASSED: '已放行',
  FAILED: '失败',
  BLOCKED: '阻塞',
  CANCELLED: '已取消',
  INTERRUPTED: '已中断',
  RESTARTING: '服务重启中',
};

const PIPELINE_TERMINAL_STATUSES = new Set(['PASSED', 'FAILED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED']);
const PIPELINE_PHASES = ['PREFLIGHT', 'PLANNING', 'EXECUTING_TASKS', 'VERIFYING'];
const PIPELINE_PHASE_SKIPS = {
  plan_only: new Set(['EXECUTING_TASKS', 'VERIFYING']),
  tasks_only: new Set(['PLANNING']),
  verify_only: new Set(['PLANNING', 'EXECUTING_TASKS']),
};

function pipelineSnapshotActive() {
  return state.pipeline?.status === 'running' || state.pipeline?.status === 'RESTARTING';
}

function pipelineConfigLocked() {
  if (state.restartingWait) return true;
  if (!pipelineSnapshotActive()) return false;
  return (state.pipeline.reqDir || state.activeReqDir) === state.activeReqDir;
}

function pipelineBlockReasons() {
  const reasons = [];
  if (!state.reqDetail) {
    reasons.push('请先选择需求');
  } else if (!state.reqDetail.prdGate?.ready) {
    const status = state.reqDetail.prdGate?.status || 'DRAFT';
    reasons.push(`PRD 未就绪（${status}）`);
  }
  if (!state.health) {
    reasons.push(state.healthError ? '环境检测失败' : '环境检测中');
  } else {
    if (state.health.agy?.available !== true) {
      const detail = state.health.agy?.error ? `（${state.health.agy.error}）` : '';
      reasons.push(`agy 不可用${detail}`);
    }
    const mode = $('pipelineMode').value;
    if (['full', 'tasks_only', 'resume'].includes(mode) && !state.health.dshPath) {
      reasons.push('dsh 未定位');
    }
  }
  if (pipelineSnapshotActive()) reasons.push('流水线正在运行');
  return reasons;
}

function renderGateAlert() {
  const el = $('gateAlert');
  const d = state.reqDetail;
  if (!d) {
    el.classList.add('hidden');
    return;
  }
  const issues = [];
  if (!d.prdGate?.ready) {
    if (d.prdGate?.issues?.length) {
      issues.push(`PRD 门禁：${d.prdGate.issues.map(escapeHtml).join('； ')}`);
    } else {
      issues.push(`PRD 门禁未就绪（${escapeHtml(d.prdGate?.status || 'DRAFT')}）`);
    }
  }
  if (state.healthError) {
    issues.push('环境检测失败，请点击右上角刷新重试');
  } else if (state.health && state.health.agy?.available !== true) {
    issues.push(`agy 未就绪${state.health.agy?.error ? `：${escapeHtml(state.health.agy.error)}` : ''}`);
  }
  const mode = $('pipelineMode').value;
  if (state.health && ['full', 'tasks_only', 'resume'].includes(mode) && !state.health.dshPath) {
    issues.push('dsh 未定位');
  }
  if (pipelineSnapshotActive()) {
    issues.push('流水线正在运行');
  }
  if (issues.length === 0) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = `<strong>全自动运行前置条件未满足：</strong> ${issues.join('； ')}`;
}

function updatePipelineButtons() {
  const btn = $('btnStartPipeline');
  if (!btn) return;
  const running = pipelineSnapshotActive();
  const locked = running || Boolean(state.restartingWait);
  const reasons = pipelineBlockReasons().filter((r) => r !== '流水线正在运行');
  btn.disabled = locked || reasons.length > 0;
  btn.title = locked
    ? '流水线正在运行或服务重启恢复中，请等待结束或先停止'
    : (reasons.length ? `无法启动：${reasons.join('； ')}` : '启动全自动流水线');
  $('btnStopPipeline').classList.toggle('hidden', !running);
  ['pipelineMode', 'runIdleTimeout', 'runHardTimeout', 'runAgyTimeoutMinutes', 'runAgyMode', 'runMaxRework',
    'runProvider', 'runProviderCustom', 'runDshModel', 'runDshModelCustom', 'runDshEffort',
    'runAgyModel', 'runAgyEffort', 'runAutoSelfHeal', 'btnSaveReqConfig'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = locked;
  });
  if (state.taskModelTarget) updateTaskModelModalState();
  renderGateAlert();
}

function pipelinePhaseIndex(p) {
  const phase = p.phase || p.currentPhase || '';
  const tasks = Array.isArray(p.tasks) ? p.tasks : Object.values(p.taskStates || {});
  if (phase === 'PREFLIGHT') return 0;
  if (phase === 'PLANNING') return 1;
  if (phase === 'EXECUTING_TASKS' || phase === 'REWORK_LOOP') return 2;
  if (phase === 'VERIFYING') return 3;
  if (PIPELINE_TERMINAL_STATUSES.has(phase) || PIPELINE_TERMINAL_STATUSES.has(p.status)) {
    if (p.status === 'PASSED') return 4;
    if (tasks.some((t) => t?.status === 'failed')) return 2;
    if ((p.verifyingCount || 0) > 0) return 3;
    if (tasks.length > 0 || (p.reworkRound || 0) > 0) return 2;
    return 1;
  }
  if ((p.verifyingCount || 0) > 0) return 3;
  if (tasks.length > 0) return 2;
  return 1;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function updatePipelineMeta() {
  const p = state.pipeline;
  if (!p) return;
  const running = p.status === 'running' || p.status === 'RESTARTING' || Boolean(state.restartingWait);
  const taskStates = Object.values(p.taskStates || {});
  const total = state.reqDetail?.tasks?.length || taskStates.length;
  const settled = taskStates.filter((t) => ['passed', 'failed', 'skipped'].includes(t?.status)).length;
  const totalText = `T${String(total).padStart(2, '0')}`;
  if (p.currentTaskId && total > 0) {
    $('pipelineTaskProgress').textContent = `${p.currentTaskId}/${totalText}`;
  } else if (total > 0) {
    $('pipelineTaskProgress').textContent = `${settled}/${totalText}`;
  } else {
    $('pipelineTaskProgress').textContent = '-';
  }

  $('pipelineRework').textContent = `${p.reworkRound || 0}/${p.maxReworkRounds ?? 2}`;

  const start = Date.parse(p.startedAt || '');
  const end = running ? Date.now() : Date.parse(p.finishedAt || '') || Date.now();
  $('pipelineElapsed').textContent = Number.isFinite(start) ? formatDuration(end - start) : '00:00';

  const idleEl = $('pipelineIdleTag');
  if (!running) {
    idleEl.classList.remove('warn');
    idleEl.innerHTML = '空闲计时 <b>已结束</b>';
    return;
  }
  const last = Date.parse(p.lastActivityAt || '');
  const idleSeconds = Number.isFinite(last) ? Math.max(0, Math.floor((Date.now() - last) / 1000)) : 0;
  idleEl.classList.toggle('warn', idleSeconds >= 60);
  idleEl.innerHTML = idleSeconds < 5
    ? '空闲计时 <b>活跃中</b>'
    : `空闲计时 <b>距上次事件 ${idleSeconds}s</b>`;
}

function renderPipelinePanel() {
  const panel = $('pipelinePanel');
  const p = state.pipeline;
  if (!p) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');

  const status = p.status || 'running';
  const restarting = status === 'RESTARTING' || Boolean(state.restartingWait);
  const running = status === 'running' || status === 'RESTARTING';
  const terminalStatus = PIPELINE_TERMINAL_STATUSES.has(status) ? status : '';
  const badge = $('pipelineStatusBadge');
  const badgeClass = restarting
    ? 'badge-restarting'
    : running
      ? 'badge-running'
      : status === 'PASSED'
        ? 'badge-ok'
        : status === 'FAILED'
          ? 'badge-error'
          : status === 'BLOCKED' || status === 'INTERRUPTED'
            ? 'badge-blocked'
            : 'badge-draft';
  badge.className = `badge ${badgeClass}`;
  badge.textContent = restarting ? '服务重启中' : running ? '运行中' : (PIPELINE_STATUS_LABELS[status] || status);

  $('pipelineModeLabel').textContent = `模式：${PIPELINE_MODE_LABELS[p.mode] || p.mode || '-'}`;

  const activeIndex = pipelinePhaseIndex(p);
  const skipSet = PIPELINE_PHASE_SKIPS[p.mode] || new Set();
  panel.querySelectorAll('.pipeline-phase').forEach((el) => {
    const phase = el.dataset.phase;
    el.classList.remove('done', 'current', 'blocked', 'pending', 'skipped');
    if (phase === 'TERMINAL') {
      if (running) el.classList.add('pending');
      else if (terminalStatus === 'PASSED') el.classList.add('done');
      else el.classList.add('blocked');
      return;
    }
    const idx = PIPELINE_PHASES.indexOf(phase);
    if (skipSet.has(phase)) {
      el.classList.add('skipped');
    } else if (idx < activeIndex) {
      el.classList.add('done');
    } else if (idx === activeIndex) {
      if (running) el.classList.add('current');
      else if (terminalStatus === 'PASSED') el.classList.add('done');
      else el.classList.add('blocked');
    } else {
      el.classList.add('pending');
    }
  });

  $('pipelineTerminalHint').textContent = restarting ? '等待服务恢复续跑…' : running ? '待定' : (PIPELINE_STATUS_LABELS[status] || status);
  $('pipelineRestartNotice').classList.toggle('hidden', !restarting);

  const errorEl = $('pipelineErrorBar');
  if (!running && status !== 'PASSED' && status !== 'CANCELLED' && p.error) {
    errorEl.classList.remove('hidden');
    errorEl.textContent = p.error;
  } else {
    errorEl.classList.add('hidden');
  }
  updatePipelineMeta();
}

function clearRestartResumeTimer() {
  if (state.restartResumeTimer) {
    clearTimeout(state.restartResumeTimer);
    state.restartResumeTimer = null;
  }
}

function resetRestartResumeTracking() {
  clearRestartResumeTimer();
  state.restartResumeDeadline = 0;
}

function resetPipelineState() {
  state.pipelineStatusSeq += 1;
  resetRestartResumeTracking();
  detachPipelineStream();
  state.pipelineRunId = '';
  state.pipeline = null;
  state.pipelineSeenEvents.clear();
  state.pipelineSeenKeys = [];
  state.pipelineLastSeq = 0;
  state.pipelineReconnectAttempt = 0;
  state.pipelineCatchupUntil = '';
  state.pendingResume = null;
  $('pipelinePanel').classList.add('hidden');
  $('pipelineRestartNotice')?.classList.add('hidden');
  renderPendingResume();
}

function renderPendingResume() {
  const bar = $('pendingResumeBar');
  if (!bar) return;
  const pending = state.pendingResume;
  if (!pending) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const round = pending.repairRound ?? '-';
  const task = pending.taskId ? `（${escapeHtml(pending.taskId)}）` : '';
  $('pendingResumeText').innerHTML = `检测到待确认的自愈续跑检查点：第 <b>${escapeHtml(String(round))}</b> 轮修复${task}，确认后继续派发。`;
}

function renderSelfHealSnapshots() {
  const wrap = $('selfHealSnapshotWrap');
  const list = $('selfHealSnapshotList');
  if (!wrap || !list) return;
  const snapshots = state.selfHealSnapshots || [];
  if (snapshots.length === 0) {
    wrap.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  list.innerHTML = snapshots.map((s) => {
    const when = s.createdAt ? new Date(s.createdAt).toLocaleString() : '-';
    const dirty = Number(s.preExistingDirty || 0);
    const untracked = Number(s.preExistingUntracked || 0);
    const truncated = s.truncated ? ' · 超出上限未全量备份' : '';
    return `<div class="pipeline-snapshot-row">
      <span class="pipeline-snapshot-id" title="${escapeHtml(String(s.snapshotId || ''))}">${escapeHtml(String(s.snapshotId || '-'))}</span>
      <span class="pipeline-snapshot-meta">${escapeHtml(when)} · 已修改 ${dirty} · 未跟踪 ${untracked}${truncated}</span>
      <button type="button" class="btn btn-ghost btn-sm" data-rollback-snapshot="${escapeHtml(String(s.snapshotId || ''))}">回滚</button>
    </div>`;
  }).join('');
  list.querySelectorAll('[data-rollback-snapshot]').forEach((btn) => {
    btn.addEventListener('click', () => rollbackSelfHealSnapshot(btn.dataset.rollbackSnapshot));
  });
}

async function loadSelfHealSnapshots() {
  if (!state.activeWorkspace || !state.activeReqDir) return;
  try {
    const data = await api(`/api/reqs/self-heal-snapshots?workDir=${encodeURIComponent(state.activeWorkspace)}&reqDir=${encodeURIComponent(state.activeReqDir)}`);
    state.selfHealSnapshots = data.snapshots || [];
    renderSelfHealSnapshots();
  } catch {
    // 快照列表属于辅助信息，加载失败不打扰主流程。
  }
}

async function rollbackSelfHealSnapshot(snapshotId) {
  if (!snapshotId) return;
  if (!confirm(`确定回滚到自愈前快照 ${snapshotId} 吗？本次自愈期间产生的改动会被还原。`)) return;
  try {
    const data = await api('/api/reqs/self-heal-rollback', {
      method: 'POST',
      body: JSON.stringify({ workDir: state.activeWorkspace, reqDir: state.activeReqDir, snapshotId }),
    });
    toast(`已回滚快照 ${snapshotId}（还原 ${data.restored?.length || 0}、撤销 ${data.removed?.length || 0}）`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
  await loadSelfHealSnapshots();
  refreshPipelineState();
}

async function claimPendingResume() {
  if (!state.activeWorkspace || !state.activeReqDir) return;
  try {
    const data = await api('/api/pipeline/claim-resume', {
      method: 'POST',
      body: JSON.stringify({ workDir: state.activeWorkspace, reqDir: state.activeReqDir }),
    });
    toast(data.claimed ? '已确认，自愈续跑继续派发' : '检查点已失效', data.claimed ? 'success' : 'error');
  } catch (err) {
    toast(err.message, 'error');
  }
  await refreshPipelineState();
}

function detachPipelineStream() {
  if (state.pipelineReconnectTimer) {
    clearTimeout(state.pipelineReconnectTimer);
    state.pipelineReconnectTimer = null;
  }
  if (state.pipelineSource) {
    state.pipelineSource.close();
    state.pipelineSource = null;
  }
  state.pipelineRunId = '';
  state.pipelineReconnectAttempt = 0;
}

function attachPipelineStream(runId) {
  if (!runId || state.pipeline?.status !== 'running') return;
  if (state.pipelineSource && state.pipelineRunId === runId) return;
  if (state.pipelineReconnectTimer) {
    clearTimeout(state.pipelineReconnectTimer);
    state.pipelineReconnectTimer = null;
  }
  if (state.pipelineRunId !== runId) {
    state.pipelineLastSeq = 0;
    state.pipelineReconnectAttempt = 0;
  }
  if (state.pipelineSource) {
    state.pipelineSource.close();
    state.pipelineSource = null;
  }
  state.pipelineRunId = runId;
  state.pipelineCatchupUntil = state.pipeline.lastActivityAt || '';
  connectPipelineStream(runId);
}

function connectPipelineStream(runId) {
  if (state.pipeline?.status !== 'running') return;
  const params = new URLSearchParams({
    runId,
    workDir: state.activeWorkspace,
    reqDir: state.activeReqDir,
  });
  if (state.pipelineLastSeq > 0) params.set('since', String(state.pipelineLastSeq));
  const es = new EventSource(`/api/pipeline/stream?${params.toString()}`);
  state.pipelineSource = es;

  es.onopen = () => {
    state.pipelineReconnectAttempt = 0;
  };

  es.onmessage = (msg) => {
    let ev;
    try {
      ev = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (Number.isInteger(ev.seq)) {
      state.pipelineLastSeq = Math.max(state.pipelineLastSeq, ev.seq);
    }
    const key = Number.isInteger(ev.seq)
      ? `seq:${ev.seq}`
      : [ev.ts, ev.source, ev.kind, ev.taskId || '', ev.text || ''].join('|');
    if (state.pipelineSeenEvents.has(key)) return;
    state.pipelineSeenEvents.add(key);
    state.pipelineSeenKeys.push(key);
    if (state.pipelineSeenKeys.length > 2000) {
      const oldest = state.pipelineSeenKeys.shift();
      if (oldest) state.pipelineSeenEvents.delete(oldest);
    }
    appendLogLine(ev);
    if (ev.kind === 'service_restarting') {
      enterServiceRestartWait({ source: 'pipeline', taskId: ev.taskId || '', reqDir: state.activeReqDir });
      return;
    }
    applyPipelineEvent(ev);
    if (ev.kind === 'terminal') {
      detachPipelineStream();
    }
  };

  es.onerror = () => {
    if (state.pipelineSource !== es) return;
    es.close();
    state.pipelineSource = null;
    if (state.restartingWait) {
      enterServiceRestartWait({ source: 'pipeline', reqDir: state.activeReqDir });
      return;
    }
    if (state.pipelineReconnectAttempt >= 10) {
      toast('流水线事件流重连失败，请手动刷新', 'error');
      return;
    }
    const delay = Math.min(15_000, 1000 * 2 ** state.pipelineReconnectAttempt);
    state.pipelineReconnectAttempt += 1;
    state.pipelineReconnectTimer = setTimeout(() => {
      state.pipelineReconnectTimer = null;
      if (state.pipeline?.status === 'RESTARTING' && state.activeReqDir) {
        enterServiceRestartWait({ source: 'pipeline', reqDir: state.activeReqDir });
      } else if (state.pipeline?.status === 'running' && state.activeReqDir && state.pipelineRunId === runId) {
        connectPipelineStream(runId);
      }
    }, delay);
  };
}

function applyPipelineEvent(ev) {
  const p = state.pipeline;
  if (!p) return;
  if (ev.kind === 'terminal') {
    handlePipelineTerminal(ev.status || 'FAILED', ev.text || '');
    return;
  }
  if (state.pipelineCatchupUntil && ev.ts && ev.ts <= state.pipelineCatchupUntil) return;
  if (ev.ts && (!p.lastActivityAt || ev.ts > p.lastActivityAt)) p.lastActivityAt = ev.ts;

  if (ev.kind === 'phase') {
    if (ev.phase) p.phase = ev.phase;
    if (ev.phase === 'REWORK_LOOP') {
      p.reworkRound = Math.min((p.reworkRound || 0) + 1, p.maxReworkRounds ?? 3);
    }
  } else if (ev.kind.startsWith('task_') && ev.taskId) {
    p.currentTaskId = ev.taskId;
    const states = { ...(p.taskStates || {}) };
    const previous = states[ev.taskId] || { taskId: ev.taskId };
    const status = ev.kind === 'task_start'
      ? 'running'
      : ev.kind === 'task_skip'
        ? 'skipped'
        : ev.kind === 'task_passed'
          ? 'passed'
          : ev.kind === 'task_failed'
            ? 'failed'
            : previous.status;
    states[ev.taskId] = {
      ...previous,
      taskId: ev.taskId,
      status,
      ok: status === 'passed' || status === 'skipped' ? true : status === 'failed' ? false : null,
      finishedAt: status === 'running' ? null : (ev.ts || new Date().toISOString()),
    };
    p.taskStates = states;
    p.tasks = Object.values(states);
  } else if (ev.kind === 'error') {
    p.error = ev.text || p.error;
  } else if (ev.kind === 'run_start') {
    p.status = 'running';
  }

  renderPipelinePanel();
  updatePipelineButtons();
  if (state.reqDetail && (ev.kind.startsWith('task_') || ev.kind === 'run_start')) {
    renderTaskCards();
  }
}

function handlePipelineTerminal(status, detailText, { force = false } = {}) {
  const p = state.pipeline;
  if (!p) return;
  if (!force && PIPELINE_TERMINAL_STATUSES.has(p.status)) return;
  detachPipelineStream();
  p.status = status;
  p.phase = status;
  p.finishedAt = p.finishedAt || new Date().toISOString();
  if (status !== 'PASSED' && detailText) p.error = p.error || detailText;
  state.pipelineCatchupUntil = '';
  renderPipelinePanel();
  updatePipelineButtons();
  if (state.reqDetail && (p.reqDir || state.activeReqDir) === state.activeReqDir) {
    renderTaskCards();
  }

  const label = PIPELINE_STATUS_LABELS[status] || status;
  $('consoleJobMeta').textContent = `流水线结束: ${label}`;
  if (status === 'PASSED') {
    toast('✅ 全自动流水线已放行', 'ok');
  } else if (status === 'CANCELLED') {
    toast('流水线已停止', 'ok');
  } else {
    toast(`流水线结束：${label}`, 'error');
  }

  if ((p.reqDir || state.activeReqDir) === state.activeReqDir) {
    loadRequirements(true).catch((err) => toast(`刷新需求状态失败：${err.message}`, 'error'));
    if (status === 'PASSED') {
      reloadActiveReqDetail().catch((err) => toast(`刷新文档树失败：${err.message}`, 'error'));
    }
  }
}

async function refreshPipelineState({ restartRecovery = false } = {}) {
  if (!state.activeWorkspace || !state.activeReqDir) {
    resetPipelineState();
    updatePipelineButtons();
    return;
  }
  const workDir = state.activeWorkspace;
  const reqDir = state.activeReqDir;
  const seq = ++state.pipelineStatusSeq;
  try {
    const data = await api(`/api/pipeline/status?workDir=${encodeURIComponent(workDir)}&reqDir=${encodeURIComponent(reqDir)}`);
    if (seq !== state.pipelineStatusSeq || state.activeWorkspace !== workDir || state.activeReqDir !== reqDir) return;
    const snapshot = data.activeRun || data.persistedState || null;
    if (!snapshot || (snapshot.reqDir && snapshot.reqDir !== reqDir)) {
      resetPipelineState();
      updatePipelineButtons();
      return;
    }
    clearRestartResumeTimer();
    const previous = state.pipeline;
    const wasActive = (previous?.status === 'running' || previous?.status === 'RESTARTING') && previous.runId === snapshot.runId;
    state.pipeline = snapshot;
    state.pendingResume = data.pendingResume || null;
    renderPendingResume();
    renderPipelinePanel();
    updatePipelineButtons();
    const snapshotKey = `${state.activeWorkspace}::${reqDir}`;
    if (state.selfHealLoadedReqDir !== snapshotKey) {
      state.selfHealLoadedReqDir = snapshotKey;
      loadSelfHealSnapshots();
    }
    if (state.reqDetail) renderTaskCards();
    if (snapshot.status === 'RESTARTING') {
      if (!state.restartingWait) {
        if (wasActive && !restartRecovery) {
          enterServiceRestartWait({ source: 'pipeline', taskId: snapshot.currentTaskId || '', reqDir });
        } else {
          // 页面初始化或重启恢复刚完成时，服务可能已经在线，只是流水线尚未续跑。
          // 此时不能再次等待 PID 变化，否则会误判为 90 秒超时；改为轮询直到状态离开 RESTARTING。
          scheduleRestartResumeRefresh(reqDir);
        }
      }
      return;
    }
    state.restartResumeDeadline = 0;
    if (snapshot.status === 'running') {
      attachPipelineStream(snapshot.runId);
    } else if (wasActive) {
      handlePipelineTerminal(snapshot.status, snapshot.error || '流水线已结束', { force: true });
    }
  } catch (err) {
    if (seq !== state.pipelineStatusSeq) return;
    if (restartRecovery && state.activeReqDir === reqDir && !state.restartingWait) {
      scheduleRestartResumeRefresh(reqDir);
      return;
    }
    if (!state.pipeline) {
      $('pipelinePanel').classList.add('hidden');
      updatePipelineButtons();
    }
  }
}

function scheduleRestartResumeRefresh(reqDir) {
  if (state.restartResumeTimer || state.restartingWait) return;
  if (!state.restartResumeDeadline) {
    state.restartResumeDeadline = Date.now() + RESTART_WAIT_TIMEOUT_MS;
  }
  if (Date.now() >= state.restartResumeDeadline) {
    state.restartResumeDeadline = 0;
    finishRestartWaitTimeout({ timer: null });
    return;
  }
  state.restartResumeTimer = setTimeout(() => {
    state.restartResumeTimer = null;
    if (!state.restartingWait && state.activeReqDir === reqDir) {
      refreshPipelineState({ restartRecovery: true });
    }
  }, RESTART_POLL_INTERVAL_MS);
}

function enterServiceRestartWait({ source = 'pipeline', taskId = '', reqDir = '' } = {}) {
  if (state.restartingWait) return;
  resetRestartResumeTracking();
  const targetReqDir = reqDir || state.activeReqDir;
  const previous = { ...state.serverInstance };
  const wait = {
    source,
    taskId,
    reqDir: targetReqDir,
    previous,
    startedAt: Date.now(),
    timer: null,
  };
  state.restartingWait = wait;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  detachPipelineStream();
  appendLogLine({
    ts: new Date().toISOString(),
    source: 'pipeline',
    level: 'warn',
    kind: 'service_restarting',
    taskId,
    text: '服务正在重启，等待恢复续跑…',
  });
  $('consoleJobMeta').textContent = taskId ? `服务重启等待中: ${taskId}` : '服务重启等待中…';
  $('pipelineRestartNotice').textContent = '服务正在重启，等待恢复续跑…';
  $('pipelineRestartNotice').classList.remove('hidden');
  renderPipelinePanel();
  if (state.reqDetail) renderTaskCards();
  updatePipelineButtons();
  scheduleRestartPoll(wait);
}

function scheduleRestartPoll(wait) {
  wait.timer = setTimeout(async () => {
    if (state.restartingWait !== wait) return;
    if (Date.now() - wait.startedAt >= RESTART_WAIT_TIMEOUT_MS) {
      finishRestartWaitTimeout(wait);
      return;
    }
    const meta = await pingServer();
    if (state.restartingWait !== wait) return;
    if (meta?.ok === true) {
      const previous = wait.previous || {};
      const hasPrevious = Boolean(previous.pid || previous.startedAt);
      const pidChanged = Boolean(previous.pid && meta.pid && Number(meta.pid) !== Number(previous.pid));
      const startedChanged = Boolean(previous.startedAt && meta.startedAt && meta.startedAt !== previous.startedAt);
      if (!hasPrevious || pidChanged || startedChanged) {
        await completeServiceRestartWait(wait, meta);
        return;
      }
    }
    scheduleRestartPoll(wait);
  }, RESTART_POLL_INTERVAL_MS);
}

async function completeServiceRestartWait(wait, meta) {
  state.serverInstance = {
    pid: Number(meta.pid) || 0,
    startedAt: typeof meta.startedAt === 'string' ? meta.startedAt : '',
  };
  state.restartingWait = null;
  state.restartResumeDeadline = 0;
  clearTimeout(wait.timer);
  const pidText = state.serverInstance.pid || meta.pid || '未知';
  appendLogLine({
    ts: new Date().toISOString(),
    source: 'pipeline',
    level: 'success',
    kind: 'service_restarted',
    text: `服务已重启就绪（PID ${pidText}），正在恢复状态并重连日志流…`,
  });
  $('consoleJobMeta').textContent = '服务已恢复，正在恢复状态与日志流…';
  $('pipelineRestartNotice').classList.add('hidden');
  const wantedJobId = state.currentJobId;
  try {
    await reloadActiveReqDetail();
    await refreshPipelineState({ restartRecovery: true });
  } catch {
    // 状态恢复失败不应阻断后续日志流重连
  }
  const runningJobs = Array.isArray(state.reqDetail?.runningJobs) ? state.reqDetail.runningJobs : [];
  // 只续接“对应的”任务：优先 jobId，其次本次等待记录的 taskId，避免误挂到无关任务流上。
  const job = runningJobs.find((item) => (wantedJobId && item.jobId === wantedJobId)
    || (wait.taskId && item.taskId === wait.taskId)) || null;
  if (job) {
    state.currentJobId = job.jobId;
    state.runningTask = { reqDir: job.reqDir || wait.reqDir, taskId: job.taskId };
    $('consoleJobMeta').textContent = `运行中: ${job.taskId} (${job.provider || 'compc'})`;
    $('btnKillJob').classList.remove('hidden');
    attachJobStream(job.jobId, job.taskId);
  } else if (wantedJobId) {
    state.currentJobId = null;
    state.runningTask = null;
    $('consoleJobMeta').textContent = '服务已恢复，任务已结束';
    $('btnKillJob').classList.add('hidden');
  }
  if (state.reqDetail) renderTaskCards();
  updatePipelineButtons();
}

function finishRestartWaitTimeout(wait) {
  state.restartingWait = null;
  state.restartResumeDeadline = 0;
  clearTimeout(wait.timer);
  const text = '服务重启等待超时（约 90 秒），请手动检查服务状态后刷新页面。';
  appendLogLine({
    ts: new Date().toISOString(),
    source: 'pipeline',
    level: 'error',
    kind: 'service_restart_timeout',
    text,
  });
  $('consoleJobMeta').textContent = '服务重启等待超时，请手动检查服务状态';
  $('pipelineRestartNotice').textContent = text;
  $('pipelineRestartNotice').classList.remove('hidden');
  if (state.reqDetail) renderTaskCards();
  updatePipelineButtons();
  toast(text, 'error');
}

async function startPipeline() {
  if (pipelineSnapshotActive() || state.restartingWait) {
    toast('流水线正在运行或服务重启恢复中，请等待结束或先停止', 'error');
    return;
  }
  if (!state.activeWorkspace || !state.activeReqDir || !state.reqDetail) {
    toast('请先选择需求', 'error');
    return;
  }
  const blocked = pipelineBlockReasons();
  if (blocked.length > 0) {
    toast(`无法启动：${blocked.join('；')}`, 'error');
    updatePipelineButtons();
    return;
  }
  const mode = $('pipelineMode').value;
  const idleTimeoutSeconds = readIntInput('runIdleTimeout', DEFAULT_IDLE_TIMEOUT_SECONDS, 60, 1800);
  const hardTimeoutSeconds = readIntInput('runHardTimeout', DEFAULT_HARD_TIMEOUT_SECONDS, 120, 5400);
  if (hardTimeoutSeconds < idleTimeoutSeconds) {
    toast('硬上限超时必须大于或等于空闲超时', 'error');
    return;
  }
  const maxReworkRounds = readIntInput('runMaxRework', 2, 0, 3);
  const agyTimeoutMinutes = readIntInput('runAgyTimeoutMinutes', DEFAULT_AGY_TIMEOUT_MINUTES, 1, 120);
  const agyMode = $('runAgyMode').value;
  const agyModel = $('runAgyModel').value.trim();
  const agyEffort = $('runAgyEffort').value;
  const provider = resolveProviderValue('runProvider', 'runProviderCustom');
  const model = resolveModelControl('runDshModel', 'runDshModelCustom');
  const dshEffort = $('runDshEffort').value;
  const permissionMode = $('runPermission').value;
  const workDir = state.activeWorkspace;
  const reqDir = state.activeReqDir;
  const btn = $('btnStartPipeline');
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.innerHTML = '<span class="spinner"></span>启动中...';
  $('consoleOutput').innerHTML = '';
  $('consoleJobMeta').textContent = `流水线启动中: ${PIPELINE_MODE_LABELS[mode] || mode}`;

  try {
    const res = await api('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({
        workDir,
        reqDir,
        mode,
        idleTimeoutSeconds,
        hardTimeoutSeconds,
        agyMode,
        agyModel,
        agyEffort,
        agyTimeoutMinutes,
        maxReworkRounds,
        provider,
        model,
        dshEffort,
        permissionMode,
        autoSelfHeal: $('runAutoSelfHeal').checked,
        maxParallelTasks: Math.min(4, Math.max(1, Number($('runMaxParallelTasks')?.value) || 1)),
      }),
    });
    if (state.activeReqDir !== reqDir) return;
    state.pipelineSeenEvents.clear();
    state.pipelineCatchupUntil = '';
    const now = new Date().toISOString();
    state.pipeline = {
      runId: res.runId,
      workDir,
      reqDir,
      mode,
      status: 'running',
      phase: res.phase || 'PREFLIGHT',
      currentTaskId: null,
      reworkRound: 0,
      maxReworkRounds,
      verifyingCount: 0,
      startedAt: now,
      finishedAt: null,
      lastActivityAt: '',
      error: null,
      tasks: [],
      taskStates: {},
    };
    renderPipelinePanel();
    updatePipelineButtons();
    attachPipelineStream(res.runId);
    $('consoleJobMeta').textContent = `流水线运行中: ${PIPELINE_MODE_LABELS[mode] || mode}`;
    toast('全自动流水线已启动', 'ok');
  } catch (err) {
    toast(`启动失败：${err.message}`, 'error');
  } finally {
    btn.classList.remove('is-loading');
    btn.innerHTML = originalHtml;
    updatePipelineButtons();
  }
}

async function stopPipeline() {
  const p = state.pipeline;
  if (!p || p.status !== 'running') return;
  if (!confirm('确定停止当前全自动流水线吗？')) return;
  try {
    await api('/api/pipeline/stop', {
      method: 'POST',
      body: JSON.stringify({
        workDir: p.workDir || state.activeWorkspace,
        reqDir: p.reqDir || state.activeReqDir,
        runId: p.runId,
      }),
    });
    toast('已发送停止指令', 'ok');
    setTimeout(() => {
      if (state.pipeline?.status === 'running') refreshPipelineState();
    }, 1500);
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ==================== Git & Logs Tab ==================== */

function renderGitTab() {
  const d = state.reqDetail;
  const g = d.git;
  $('gitStatusPre').textContent = !g?.isGitRepo
    ? '当前目录不是 Git 仓库'
    : (g.statusLines.length ? g.statusLines.join('\n') : '工作区干净 (无未提交变更)');
  $('gitDiffPre').textContent = !g?.isGitRepo
    ? '-'
    : (g.diffStat || '无已跟踪文件差异');

  const logList = $('logFileList');
  if (!d.logs.length) {
    logList.innerHTML = `<div class="empty-hint">暂无运行日志</div>`;
    $('logFilePreview').textContent = '暂无日志文件';
    return;
  }
  logList.innerHTML = d.logs
    .map((l) => `<div class="doc-node" data-log="${escapeHtml(l.relPath)}"><span>${escapeHtml(l.name)}</span><span>${(l.size / 1024).toFixed(1)}KB</span></div>`)
    .join('');

  logList.querySelectorAll('.doc-node').forEach((el) => {
    el.addEventListener('click', async () => {
      logList.querySelectorAll('.doc-node').forEach((n) => n.classList.remove('active'));
      el.classList.add('active');
      const res = await api(
        `/api/reqs/file?workDir=${encodeURIComponent(state.activeWorkspace)}&reqDir=${encodeURIComponent(state.activeReqDir)}&relPath=${encodeURIComponent(el.dataset.log)}`
      );
      $('logFilePreview').textContent = (res.truncated ? '[文件较大，仅展示末尾 200KB]\n\n' : '') + (res.content || '(空文件)');
    });
  });
}

/* ==================== 日志全屏（实时日志流 / 历史运行日志） ==================== */

const FULLSCREEN_BUTTON_LABELS = { enter: '⛶ 全屏', exit: '✕ 退出全屏' };

function setFullscreenButtonState(buttonId, active) {
  const btn = $(buttonId);
  if (!btn) return null;
  btn.textContent = active ? FULLSCREEN_BUTTON_LABELS.exit : FULLSCREEN_BUTTON_LABELS.enter;
  btn.setAttribute('aria-expanded', active ? 'true' : 'false');
  return btn;
}

function enterLogFullscreen(containerId, buttonId) {
  const container = $(containerId);
  if (!container || !$(buttonId)) return;
  // 同一时刻只允许一个日志浮层：先把旧全屏平滑退出，再进入新目标
  if (state.fullscreenLog) exitLogFullscreen({ restoreFocus: false });
  state.fullscreenLog = { containerId, buttonId };
  container.classList.add('is-fullscreen');
  container.setAttribute('role', 'dialog');
  container.setAttribute('aria-modal', 'true');
  document.body.classList.add('log-fullscreen-open');
  setFullscreenButtonState(buttonId, true);
  if (containerId === 'consoleBox') {
    const out = $('consoleOutput');
    out.scrollTop = out.scrollHeight;
  }
}

function exitLogFullscreen({ restoreFocus = true } = {}) {
  const active = state.fullscreenLog;
  if (!active) return;
  state.fullscreenLog = null;
  const container = $(active.containerId);
  if (container) {
    container.classList.remove('is-fullscreen');
    container.removeAttribute('role');
    container.removeAttribute('aria-modal');
  }
  document.body.classList.remove('log-fullscreen-open');
  const trigger = setFullscreenButtonState(active.buttonId, false);
  if (restoreFocus && trigger) trigger.focus();
}

function toggleLogFullscreen(containerId, buttonId) {
  if (state.fullscreenLog?.containerId === containerId) exitLogFullscreen({ restoreFocus: true });
  else enterLogFullscreen(containerId, buttonId);
}

/* ==================== UI Helpers & Modals ==================== */

function switchTab(tabName) {
  exitLogFullscreen({ restoreFocus: false });
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
}

function openModal(id) {
  exitLogFullscreen({ restoreFocus: false });
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  if (id === 'modalNewReq' && state.isCreatingReq) return;
  $(id).classList.add('hidden');
  if (id === 'modalNewReq') resetNewReqForm();
}

const REQ_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;

const newReqValidators = {
  inputReqDir: { errId: 'errReqDir', validate: validateReqDirInput },
  inputReqTitle: { errId: 'errReqTitle', validate: validateReqTitleInput },
  inputWorktreePath: { errId: 'errWorktreePath', validate: validateWorktreeInput },
};

function validateReqDirInput() {
  const value = $('inputReqDir').value.trim();
  if (!value) return '需求目录名为必填项';
  if (!REQ_DIR_PATTERN.test(value)) {
    return '目录名需以字母或数字开头，仅支持字母、数字、点、下划线、短横线（最长 101 字符）';
  }
  if (state.requirements.some((r) => String(r.req_dir || '').toLowerCase() === value.toLowerCase())) {
    return '该需求目录已存在';
  }
  return '';
}

function validateReqTitleInput() {
  const value = $('inputReqTitle').value.trim();
  if (!value) return '需求中文名称为必填项';
  if (value.length > 100) return '需求中文名称不能超过 100 字符';
  return '';
}

function validateWorktreeInput() {
  const raw = $('inputWorktreePath').value;
  if (!raw) return '';
  if (!raw.trim()) return 'Worktree 目录不能仅包含空白字符';
  if (/[\x00-\x1f\x7f]/.test(raw)) return 'Worktree 目录不能包含控制字符';
  return '';
}

function setNewReqFieldError(inputId, errId, message) {
  const input = $(inputId);
  input.classList.toggle('input-invalid', Boolean(message));
  input.setAttribute('aria-invalid', message ? 'true' : 'false');
  $(errId).textContent = message;
}

function validateNewReqField(inputId) {
  const field = newReqValidators[inputId];
  const message = field.validate();
  setNewReqFieldError(inputId, field.errId, message);
  return Boolean(message);
}

function validateNewReqForm() {
  let firstInvalid = null;
  Object.keys(newReqValidators).forEach((inputId) => {
    if (validateNewReqField(inputId) && !firstInvalid) firstInvalid = $(inputId);
  });
  return firstInvalid;
}

function resetNewReqForm() {
  $('inputReqDir').value = '';
  $('inputReqTitle').value = '';
  $('inputWorktreePath').value = '';
  $('inputCreateBranch').checked = true;
  $('inputNewAgyModel').value = '';
  $('inputNewAgyEffort').value = '';
  $('inputNewDshProvider').value = '';
  $('inputNewDshProviderCustom').value = '';
  $('inputNewDshProviderCustom').classList.add('hidden');
  applyModelControl('inputNewDshModel', 'inputNewDshModelCustom', '');
  $('inputNewDshEffort').value = '';
  $('inputNewAgyTimeoutMinutes').value = String(DEFAULT_AGY_TIMEOUT_MINUTES);
  $('newReqAdvancedDetails').open = false;
  Object.entries(newReqValidators).forEach(([inputId, field]) => {
    setNewReqFieldError(inputId, field.errId, '');
  });
  hideNewReqStatus();
}

function showNewReqStatus(type, message) {
  const bar = $('newReqStatusBar');
  bar.classList.remove('hidden', 'is-loading', 'is-error');
  bar.classList.add(type === 'error' ? 'is-error' : 'is-loading');
  bar.innerHTML = type === 'error'
    ? `<span><strong>创建失败：</strong>${escapeHtml(message)}</span>`
    : `<span class="spinner"></span><span>${escapeHtml(message)}</span>`;
}

function hideNewReqStatus() {
  const bar = $('newReqStatusBar');
  bar.classList.add('hidden');
  bar.classList.remove('is-loading', 'is-error');
  bar.innerHTML = '';
}

function setNewReqSubmitting(submitting) {
  state.isCreatingReq = submitting;
  const btn = $('btnConfirmNewReq');
  btn.disabled = submitting;
  btn.classList.toggle('is-loading', submitting);
  btn.innerHTML = submitting ? '<span class="spinner"></span>创建中...' : '创建并生成 00-context.md';
  ['inputReqDir', 'inputReqTitle', 'inputCreateBranch', 'inputWorktreePath',
    'inputNewAgyModel', 'inputNewAgyEffort', 'inputNewDshProvider',
    'inputNewDshProviderCustom', 'inputNewDshModel', 'inputNewDshModelCustom', 'inputNewDshEffort',
    'inputNewAgyTimeoutMinutes'].forEach((id) => {
    $(id).disabled = submitting;
  });
  $('modalNewReq').querySelectorAll('button[data-close]').forEach((el) => {
    el.disabled = submitting;
  });
}

async function submitNewRequirement(e) {
  e.preventDefault();
  if (state.isCreatingReq) return;
  const firstInvalid = validateNewReqForm();
  if (firstInvalid) {
    firstInvalid.focus();
    return;
  }

  const advancedConfig = {
    agyModel: $('inputNewAgyModel').value.trim(),
    agyEffort: $('inputNewAgyEffort').value,
    dshProvider: resolveProviderValue('inputNewDshProvider', 'inputNewDshProviderCustom'),
    dshModel: resolveModelControl('inputNewDshModel', 'inputNewDshModelCustom'),
    dshEffort: $('inputNewDshEffort').value,
    agyTimeoutMinutes: readIntInput('inputNewAgyTimeoutMinutes', DEFAULT_AGY_TIMEOUT_MINUTES, 1, 120),
  };

  setNewReqSubmitting(true);
  showNewReqStatus('loading', '正在初始化需求，创建目录与 00-context.md...');

  let res;
  try {
    res = await api('/api/reqs/init', {
      method: 'POST',
      body: JSON.stringify({
        workDir: state.activeWorkspace,
        reqDir: $('inputReqDir').value.trim(),
        title: $('inputReqTitle').value.trim(),
        createBranch: $('inputCreateBranch').checked,
        worktreePath: $('inputWorktreePath').value.trim(),
        advancedConfig,
      }),
    });
  } catch (err) {
    setNewReqSubmitting(false);
    showNewReqStatus('error', err.message);
    toast(err.message, 'error');
    return;
  }

  setNewReqSubmitting(false);
  hideNewReqStatus();
  closeModal('modalNewReq');
  toast(`已初始化 ${res.req_dir}`, 'ok');

  try {
    if (res.work_dir && res.work_dir.toLowerCase() !== state.activeWorkspace.toLowerCase()) {
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: res.work_dir }) });
      state.activeReqDir = '';
      await loadWorkspaces();
    } else if (res.requirement) {
      state.requirements = [
        res.requirement,
        ...state.requirements.filter((r) => String(r.req_dir || '').toLowerCase() !== String(res.requirement.req_dir || '').toLowerCase()),
      ];
      renderReqList();
    } else {
      await loadRequirements(false);
    }
    await selectRequirement(res.req_dir, { initialDoc: '00-context.md' });
  } catch (err) {
    toast(`需求已创建，但打开工作台失败：${err.message}`, 'error');
  }
}

function bindEvents() {
  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.close));
  });

  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => switchTab(t.dataset.tab));
  });

  $('workspaceSelect').addEventListener('change', async (e) => {
    state.activeWorkspace = e.target.value;
    state.activeReqDir = '';
    state.requirements = [];
    resetPipelineState();
    $('consoleOutput').innerHTML = '';
    $('consoleJobMeta').textContent = '尚未运行';
    updatePipelineButtons();
    await loadRequirements(false);
  });

  $('btnRefreshAll').addEventListener('click', async () => {
    await Promise.all([loadHealth(), loadRequirements(true), loadDshModels(true)]);
    await syncServerInstanceMeta();
    toast('已刷新状态', 'ok');
  });

  $('btnAddWorkspace').addEventListener('click', () => {
    $('inputWorkspacePath').value = '';
    openModal('modalWorkspace');
  });

  $('btnInstallShortcut').addEventListener('click', () => {
    installDesktopShortcut();
  });

  $('btnConfirmWorkspace').addEventListener('click', async () => {
    try {
      const p = $('inputWorkspacePath').value.trim();
      await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ path: p }) });
      closeModal('modalWorkspace');
      await loadWorkspaces();
      toast('已添加并切换工作区', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btnNewReq').addEventListener('click', () => {
    resetNewReqForm();
    openModal('modalNewReq');
  });

  $('formNewReq').addEventListener('submit', submitNewRequirement);

  bindDshModelInputs();

  $('inputNewDshProvider').addEventListener('change', (e) => {
    const custom = $('inputNewDshProviderCustom');
    const isCustom = e.target.value === '__custom__';
    custom.classList.toggle('hidden', !isCustom);
    if (isCustom) custom.focus();
  });

  Object.keys(newReqValidators).forEach((inputId) => {
    const input = $(inputId);
    input.addEventListener('blur', () => validateNewReqField(inputId));
    input.addEventListener('input', () => {
      if (input.classList.contains('input-invalid')) validateNewReqField(inputId);
    });
  });

  $('btnCopyContext').addEventListener('click', async () => {
    try {
      const res = await api(
        `/api/reqs/file?workDir=${encodeURIComponent(state.activeWorkspace)}&reqDir=${encodeURIComponent(state.activeReqDir)}&relPath=00-context.md`
      );
      if (!res.exists || !res.content) {
        toast('00-context.md 不存在或为空', 'error');
        return;
      }
      await copyText(res.content, ' 00-context.md（可直接发给 Gemini 桌面端）');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btnTogglePrd').addEventListener('click', async () => {
    try {
      const cur = state.reqDetail?.prdGate?.status;
      const target = cur === 'READY' ? 'DRAFT' : 'READY';
      await api('/api/reqs/toggle-prd-status', {
        method: 'POST',
        body: JSON.stringify({
          workDir: state.activeWorkspace,
          reqDir: state.activeReqDir,
          targetStatus: target,
        }),
      });
      toast(`02-prd.md 已切换为 ${target}`, 'ok');
      await loadRequirements(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('pipelineMode').addEventListener('change', () => {
    updatePipelineButtons();
  });

  $('runProvider').addEventListener('change', (e) => {
    const custom = $('runProviderCustom');
    const isCustom = e.target.value === '__custom__';
    custom.classList.toggle('hidden', !isCustom);
    if (isCustom) custom.focus();
  });

  $('btnSaveReqConfig').addEventListener('click', () => {
    saveReqConfig();
  });

  $('btnStartPipeline').addEventListener('click', () => {
    startPipeline();
  });

  $('btnStopPipeline').addEventListener('click', () => {
    stopPipeline();
  });

  $('btnClaimResume').addEventListener('click', () => {
    claimPendingResume();
  });

  $('btnRefreshSnapshots').addEventListener('click', () => {
    loadSelfHealSnapshots();
  });

  $('btnCopyAgyPrompt').addEventListener('click', async () => {
    const prov = $('runProvider').value;
    const extra = prov === 'wb' ? '，编码模型请使用 wb 通道（deepseek-v4.1-flash）' : '';
    const prompt = `使用 run-req-pipeline 技能，目标项目路径为 ${state.activeWorkspace}，按 ${state.activeReqDir} 执行${extra}。`;
    await copyText(prompt, ' Antigravity 触发口令');
  });

  $('docTextarea').addEventListener('input', () => {
    state.editorDirty = true;
    $('editorDirtyFlag').classList.remove('hidden');
  });

  $('docTextarea').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentDoc().catch((err) => toast(err.message, 'error'));
    }
  });

  $('btnSaveDoc').addEventListener('click', () => {
    saveCurrentDoc().catch((err) => toast(err.message, 'error'));
  });

  $('btnCopyEditor').addEventListener('click', () => {
    copyText($('docTextarea').value, ` ${state.activeDocPath}`);
  });

  $('btnGenerateSummary').addEventListener('click', () => {
    generateSummaryDoc();
  });

  $('btnNewTask').addEventListener('click', () => {
    const nextNum = String((state.reqDetail?.tasks?.length || 0) + 1).padStart(2, '0');
    $('inputTaskId').value = `T${nextNum}`;
    $('inputTaskTitle').value = '';
    $('inputTaskAc').value = 'AC-01';
    $('inputTaskAllowed').value = '';
    resetNewTaskModelFields();
    openModal('modalNewTask');
  });

  $('inputTaskDshProvider').addEventListener('change', () => {
    const custom = $('inputTaskDshProviderCustom');
    const isCustom = $('inputTaskDshProvider').value === '__custom__';
    custom.classList.toggle('hidden', !isCustom);
    if (isCustom) custom.focus();
  });

  $('editTaskDshProvider').addEventListener('change', () => {
    const custom = $('editTaskDshProviderCustom');
    const isCustom = $('editTaskDshProvider').value === '__custom__';
    custom.classList.toggle('hidden', !isCustom);
    if (isCustom) custom.focus();
  });

  $('btnSaveTaskModel').addEventListener('click', () => {
    saveTaskModelOverride(false);
  });

  $('btnClearTaskModel').addEventListener('click', () => {
    saveTaskModelOverride(true);
  });

  $('btnConfirmNewTask').addEventListener('click', async () => {
    try {
      const res = await api('/api/reqs/create-task', {
        method: 'POST',
        body: JSON.stringify({
          workDir: state.activeWorkspace,
          reqDir: state.activeReqDir,
          taskId: $('inputTaskId').value.trim(),
          title: $('inputTaskTitle').value.trim(),
          acIds: $('inputTaskAc').value.trim(),
          allowedFiles: $('inputTaskAllowed').value,
          dshProvider: resolveProviderValue('inputTaskDshProvider', 'inputTaskDshProviderCustom'),
          dshModel: resolveModelControl('inputTaskDshModel', 'inputTaskDshModelCustom'),
          dshEffort: $('inputTaskDshEffort').value,
        }),
      });
      closeModal('modalNewTask');
      toast(`已创建 ${res.relPath}`, 'ok');
      await selectRequirement(state.activeReqDir);
      switchTab('docs');
      await openDoc(res.relPath);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btnConfirmFeedback').addEventListener('click', async () => {
    const fb = $('inputFeedbackText').value.trim();
    if (!fb) {
      toast('请填写精确的报错或返工说明', 'error');
      return;
    }
    const target = state.pendingFeedbackTask;
    closeModal('modalFeedback');
    if (target) {
      await dispatchDshJob(target.taskId, target.sessionId, fb);
    }
  });

  $('btnKillJob').addEventListener('click', async () => {
    if (!state.currentJobId) return;
    try {
      await api('/api/jobs/kill', { method: 'POST', body: JSON.stringify({ jobId: state.currentJobId }) });
      toast('已发送强制中止指令', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('btnCopyConsole').addEventListener('click', async () => {
    const lines = Array.from($('consoleOutput').querySelectorAll('.log-line'))
      .map((el) => el.textContent)
      .filter(Boolean);
    const text = lines.join('\n');
    if (!text) {
      toast('暂无日志可复制', 'error');
      return;
    }
    await copyText(text, '实时日志');
  });

  $('btnCopyLogFile').addEventListener('click', async () => {
    const hasActive = Boolean($('logFileList').querySelector('.doc-node.active'));
    const text = $('logFilePreview').textContent || '';
    if (!hasActive || !text || text === '(空文件)') {
      toast('请先选择左侧有内容的历史日志文件', 'error');
      return;
    }
    await copyText(text, '历史运行日志');
  });

  $('btnClearConsole').addEventListener('click', () => {
    $('consoleOutput').innerHTML = '';
  });

  $('btnRefreshGit').addEventListener('click', async () => {
    if (state.activeReqDir) await selectRequirement(state.activeReqDir);
    toast('已刷新 Git 状态', 'ok');
  });

  $('btnFullscreenConsole').addEventListener('click', () => toggleLogFullscreen('consoleBox', 'btnFullscreenConsole'));
  $('btnFullscreenHistoryLog').addEventListener('click', () => toggleLogFullscreen('historyLogCard', 'btnFullscreenHistoryLog'));

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.fullscreenLog) return;
    // 上层业务 Modal 打开时把 Esc 留给弹窗语义，避免同时关闭日志全屏
    if (document.querySelector('.modal:not(.hidden)')) return;
    e.preventDefault();
    exitLogFullscreen({ restoreFocus: true });
  });
}

async function initWorkspaces() {
  try {
    await loadWorkspaces();
  } catch (err) {
    renderReqListError(`工作区加载失败：${err.message}`, initWorkspaces);
  }
}


/* ==================== Provider 适配器管理 & 阶段路由 ==================== */

state.providers = state.providers || [];
state.diffAnnotations = state.diffAnnotations || [];

function renderStageProviderSelects() {
  const list = state.providers || [];
  ['runStagePlanningProvider', 'runStageVerifyProvider'].forEach((id) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '<option value="">默认 (agy)</option>' + list
      .filter((p) => p.id !== 'dsh')
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)} (${escapeHtml(p.name)})</option>`)
      .join('');
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  });
  if (state.reqDetail?.reqConfig) {
    if ($('runStagePlanningProvider')) $('runStagePlanningProvider').value = state.reqDetail.reqConfig.stages?.planning?.provider || '';
    if ($('runStageVerifyProvider')) $('runStageVerifyProvider').value = state.reqDetail.reqConfig.stages?.verify?.provider || '';
  }
}

async function loadProviders({ includeHealth = false, refresh = false } = {}) {
  try {
    const qs = new URLSearchParams();
    if (includeHealth) qs.set('health', '1');
    if (refresh) qs.set('refresh', '1');
    const url = qs.toString() ? `/api/providers?${qs}` : '/api/providers';
    const res = await api(url);
    state.providers = Array.isArray(res.providers) ? res.providers : [];
    renderStageProviderSelects();
    renderProvidersModalList();
  } catch (err) {
    toast(`加载适配器失败：${err.message}`, 'error');
  }
}

function renderProvidersModalList() {
  const wrap = $('providerList');
  if (!wrap) return;
  if (!state.providers.length) {
    wrap.innerHTML = '<div class="empty-hint">暂无已注册适配器</div>';
    return;
  }
  wrap.innerHTML = state.providers.map((p) => {
    const h = p.health;
    const healthHtml = h
      ? (h.available
          ? `<span class="badge badge-passed">在线${h.version ? ` v${escapeHtml(h.version)}` : ''}</span>`
          : `<span class="badge badge-failed" title="${escapeHtml(h.error || '不可用')}">不可用</span>`)
      : `<span class="badge badge-draft">${p.builtin ? '内置' : '自定义'}</span>`;
    const caps = [
      p.capabilities?.supportsResume ? '续接' : '',
      p.capabilities?.supportsEffort ? '思考等级' : '',
      p.capabilities?.supportsPermissions ? '权限控制' : '',
      p.capabilities?.streamFormat ? `流:${p.capabilities.streamFormat}` : '',
    ].filter(Boolean).join(' · ');
    const delBtn = p.builtin
      ? ''
      : `<button class="btn btn-ghost btn-sm" data-del-provider="${escapeHtml(p.id)}" type="button">删除</button>`;
    return `
      <div class="provider-card">
        <div class="provider-card-head">
          <strong>${escapeHtml(p.id)}</strong>
          <div>${healthHtml} ${delBtn}</div>
        </div>
        <div class="provider-card-meta">${escapeHtml(p.name)}</div>
        <div class="provider-card-meta">${escapeHtml(caps || 'CLI 适配器')}</div>
      </div>`;
  }).join('');

  wrap.querySelectorAll('[data-del-provider]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delProvider;
      try {
        await api('/api/providers/custom', { method: 'DELETE', body: JSON.stringify({ id }) });
        toast(`已移除自定义适配器 ${id}`, 'ok');
        await loadProviders({ includeHealth: false });
      } catch (err) {
        toast(`移除失败：${err.message}`, 'error');
      }
    });
  });
}

async function submitCustomProvider() {
  const id = $('inputCustomProviderId').value.trim();
  const name = $('inputCustomProviderName').value.trim() || id;
  const command = $('inputCustomProviderCmd').value.trim();
  const streamFormat = $('inputCustomProviderFormat').value;
  const argsRaw = $('inputCustomProviderArgs').value.trim();
  const argsTemplate = argsRaw ? argsRaw.split(/\s+/).filter(Boolean) : ['{{prompt}}'];
  if (!id || !command) {
    toast('请填写适配器 ID 与可执行命令', 'error');
    return;
  }
  try {
    await api('/api/providers/custom', {
      method: 'POST',
      body: JSON.stringify({ id, name, command, streamFormat, argsTemplate }),
    });
    $('inputCustomProviderId').value = '';
    $('inputCustomProviderName').value = '';
    $('inputCustomProviderCmd').value = '';
    toast(`已注册自定义适配器 ${id}`, 'ok');
    await loadProviders({ includeHealth: true, refresh: true });
  } catch (err) {
    toast(`注册失败：${err.message}`, 'error');
  }
}

/* ==================== Tab 3: 行级 Unified Diff 审查与批注回流 ==================== */

function buildDiffAnnotationsMarkdown() {
  if (!state.diffAnnotations.length) return '';
  const lines = ['请按以下行级代码审查批注逐条修改：', ''];
  state.diffAnnotations.forEach((n, idx) => {
    lines.push(`${idx + 1}. \`${n.file}:${n.line}\`：${n.comment}`);
    if (n.snippet) lines.push(`   - 代码行：\`${n.snippet.trim().slice(0, 120)}\``);
  });
  return lines.join('\n');
}

function renderDiffAnnotationsBar() {
  const bar = $('diffAnnotationsBar');
  const listEl = $('diffAnnotationsList');
  const countEl = $('diffAnnotationsCount');
  const taskSel = $('diffReworkTaskSelect');
  if (!bar || !listEl || !countEl) return;

  if (!state.diffAnnotations.length) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  countEl.textContent = `${state.diffAnnotations.length} 条批注`;

  if (taskSel && state.reqDetail?.tasks) {
    const prev = taskSel.value;
    taskSel.innerHTML = state.reqDetail.tasks.length
      ? state.reqDetail.tasks.map((t) => `<option value="${escapeHtml(t.taskId)}" data-session="${escapeHtml(t.sessionId || '')}">${escapeHtml(t.taskId)}</option>`).join('')
      : '<option value="">无子任务</option>';
    if (prev && [...taskSel.options].some((o) => o.value === prev)) taskSel.value = prev;
  }

  listEl.innerHTML = state.diffAnnotations.map((n, idx) => `
    <div class="diff-note-item">
      <div><span class="diff-note-loc">${escapeHtml(n.file)}:${escapeHtml(String(n.line))}</span>${escapeHtml(n.comment)}</div>
      <button class="btn btn-ghost btn-sm" data-rm-note="${idx}" type="button">✕</button>
    </div>
  `).join('');

  listEl.querySelectorAll('[data-rm-note]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.diffAnnotations.splice(Number(btn.dataset.rmNote), 1);
      renderDiffAnnotationsBar();
    });
  });
}

async function loadUnifiedDiff() {
  if (!state.activeWorkspace) return;
  const body = $('diffViewerBody');
  const meta = $('diffSummaryMeta');
  if (!body) return;
  body.innerHTML = '<div class="empty-hint">正在加载行级 Diff...</div>';
  try {
    const res = await api(`/api/reqs/git-diff?workDir=${encodeURIComponent(state.activeWorkspace)}`);
    if (!res.isGitRepo) {
      meta.textContent = '非 Git 仓库';
      body.innerHTML = '<div class="empty-hint">当前工作区不是 Git 仓库</div>';
      return;
    }
    if (!res.files?.length) {
      meta.textContent = '工作区无变更';
      body.innerHTML = '<div class="empty-hint">当前没有已跟踪文件的行级变更</div>';
      return;
    }
    const totalAdd = res.files.reduce((s, f) => s + (f.additions || 0), 0);
    const totalDel = res.files.reduce((s, f) => s + (f.deletions || 0), 0);
    meta.textContent = `${res.files.length} 个文件 (+${totalAdd} / -${totalDel})${res.truncated ? ' [已截断]' : ''}`;

    body.innerHTML = res.files.map((fileObj) => {
      const hunksHtml = fileObj.hunks.map((hunk) => {
        const linesHtml = hunk.lines.map((ln) => {
          const cls = ln.type === 'add' ? 'diff-add' : (ln.type === 'del' ? 'diff-del' : 'diff-ctx');
          const sign = ln.type === 'add' ? '+' : (ln.type === 'del' ? '-' : ' ');
          const lineNo = ln.newLine ?? ln.oldLine ?? 0;
          return `<div class="diff-line ${cls}" data-file="${escapeHtml(fileObj.file)}" data-line="${lineNo}" data-code="${escapeHtml(ln.content)}"><span class="diff-ln">${ln.oldLine ?? ''}</span><span class="diff-ln">${ln.newLine ?? ''}</span><span class="diff-sign">${sign}</span><span class="diff-code">${escapeHtml(ln.content)}</span></div>`;
        }).join('');
        return `<div class="diff-hunk-header">${escapeHtml(hunk.header)}</div>${linesHtml}`;
      }).join('');
      return `<div class="diff-file-block"><div class="diff-file-header"><span>${escapeHtml(fileObj.file)}</span><span><span class="diff-stat-add">+${fileObj.additions}</span><span class="diff-stat-del">-${fileObj.deletions}</span></span></div>${hunksHtml}</div>`;
    }).join('');

    body.querySelectorAll('.diff-line').forEach((row) => {
      row.addEventListener('click', () => {
        const file = row.dataset.file;
        const line = row.dataset.line;
        const snippet = row.dataset.code || '';
        const comment = window.prompt(`为 ${file}:${line} 添加审查批注：`, '');
        if (!comment || !comment.trim()) return;
        state.diffAnnotations.push({ file, line, snippet, comment: comment.trim() });
        renderDiffAnnotationsBar();
        toast(`已添加批注：${file}:${line}`, 'ok');
      });
    });
  } catch (err) {
    meta.textContent = '加载失败';
    body.innerHTML = `<div class="empty-hint">加载 Diff 失败：${escapeHtml(err.message)}</div>`;
  }
}

state.dshChannels = state.dshChannels || {};

async function loadDshChannels() {
  try {
    const res = await api('/api/dsh/channels');
    state.dshChannels = res.channels || {};
    renderDshChannelsList();
  } catch (err) {
    toast(`加载 dsh 通道失败：${err.message}`, 'error');
  }
}

const DSH_PROTOCOLS = [
  { value: 'openai-chat', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Google Gemini' },
];

function parseModelsCsv(raw) {
  return [...new Set(String(raw || '').split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean))];
}

function renderProbedModelChips(chipsWrap, modelsInput, probedModels) {
  if (!chipsWrap || !modelsInput) return;
  if (!probedModels || !probedModels.length) {
    chipsWrap.classList.add('empty');
    chipsWrap.textContent = '未获取到远程模型，可直接手动输入模型 ID';
    return;
  }
  chipsWrap.classList.remove('empty');
  const syncChipStates = () => {
    const selected = new Set(parseModelsCsv(modelsInput.value));
    chipsWrap.querySelectorAll('.dsh-model-chip').forEach((chip) => {
      const id = chip.dataset.modelId;
      const isSel = selected.has(id);
      chip.classList.toggle('selected', isSel);
      chip.textContent = `${isSel ? '✓ ' : '+ '}${id}`;
    });
  };
  chipsWrap.innerHTML = probedModels
    .map((m) => `<button type="button" class="dsh-model-chip" data-model-id="${escapeHtml(m)}">${escapeHtml(m)}</button>`)
    .join('');
  syncChipStates();
  chipsWrap.querySelectorAll('.dsh-model-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const id = chip.dataset.modelId;
      const list = parseModelsCsv(modelsInput.value);
      const idx = list.indexOf(id);
      if (idx >= 0) list.splice(idx, 1);
      else list.push(id);
      modelsInput.value = list.join(', ');
      syncChipStates();
    });
  });
}

async function probeModelsForFields({ channel = '', baseURL, apiKey, apiKeyEnv, protocol, chipsWrap, modelsInput, btn }) {
  const original = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '拉取中...'; }
  try {
    const res = await api('/api/dsh/channels/probe-models', {
      method: 'POST',
      body: JSON.stringify({ channel, baseURL, apiKey, apiKeyEnv, protocol }),
    });
    const models = Array.isArray(res.models) ? res.models : [];
    renderProbedModelChips(chipsWrap, modelsInput, models);
    if (models.length) {
      toast(`已获取 ${models.length} 个可用模型，点击标签即可加入/移除`, 'ok');
    } else {
      toast(`未获取到模型${res.error ? `（${res.error}）` : ''}`, 'error');
    }
  } catch (err) {
    toast(`获取可用模型失败：${err.message}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}

function renderDshChannelsList() {
  const wrap = $('dshChannelList');
  if (!wrap) return;
  const entries = Object.entries(state.dshChannels || {});
  if (!entries.length) {
    wrap.innerHTML = '<div class="empty-hint">暂无 dsh 通道</div>';
    return;
  }
  const modelMeta = state.dshModels?.providers || {};
  wrap.innerHTML = entries.map(([name, ch]) => {
    const mInfo = modelMeta[name] || {};
    const modelsText = (ch.models || mInfo.configured || []).join(', ');
    const keyPlaceholder = ch.hasApiKey
      ? `已配置 (${ch.apiKeyMasked || '****'}，来源: ${ch.apiKeySource === 'panel' ? '控制台' : '环境变量'})，留空保持不变`
      : '输入 API 密钥（留空则读取环境变量）';
    const remoteHint = mInfo.remoteCount
      ? `远程已发现 ${mInfo.remoteCount} 个模型`
      : (mInfo.remoteError ? `远程拉取: ${mInfo.remoteError}` : '本地配置模型');
    const isBuiltin = name === 'compc' || name === 'wb';
    const actionSecondary = isBuiltin
      ? `<button class="btn btn-ghost btn-sm" data-reset-channel="${escapeHtml(name)}" type="button" title="清除控制台覆盖，恢复默认配置">恢复默认</button>`
      : `<button class="btn btn-ghost btn-sm" data-del-channel="${escapeHtml(name)}" type="button">删除通道</button>`;
    const protoOpts = DSH_PROTOCOLS.map((pr) => `<option value="${pr.value}" ${(ch.protocol || 'openai-chat') === pr.value ? 'selected' : ''}>${escapeHtml(pr.label)}</option>`).join('');

    return `
      <div class="dsh-channel-card" data-channel="${escapeHtml(name)}">
        <div class="dsh-channel-head">
          <div class="dsh-channel-title">
            <strong>${escapeHtml(name)}</strong>
            ${ch.displayName && ch.displayName !== name ? `<span class="console-meta">${escapeHtml(ch.displayName)}</span>` : ''}
            ${ch.isDefault ? '<span class="badge badge-progress">默认</span>' : ''}
            <span class="badge ${ch.reachable ? 'badge-passed' : 'badge-draft'}">${ch.reachable ? '在线' : '离线/未探测'}</span>
            <span class="dsh-channel-endpoint">${escapeHtml(ch.endpoint || ch.baseURL || '-')}</span>
          </div>
          <div>${actionSecondary}</div>
        </div>
        <div class="dsh-channel-grid">
          <div class="dsh-channel-field">
            <label class="field-label">显示名称</label>
            <input class="input" data-field="displayName" value="${escapeHtml(ch.displayName || name)}" placeholder="${escapeHtml(name)}" />
          </div>
          <div class="dsh-channel-field">
            <label class="field-label">API 协议</label>
            <select class="select" data-field="protocol">${protoOpts}</select>
          </div>
          <div class="dsh-channel-field">
            <label class="field-label">API 地址 (baseURL)</label>
            <input class="input" data-field="baseURL" value="${escapeHtml(ch.baseURL || '')}" placeholder="http://127.0.0.1:8788/v1" />
          </div>
          <div class="dsh-channel-field">
            <label class="field-label">环境变量名 (apiKeyEnv)</label>
            <input class="input" data-field="apiKeyEnv" value="${escapeHtml(ch.apiKeyEnv || '')}" placeholder="例如 COMPC_API_KEY" />
          </div>
          <div class="dsh-channel-field dsh-channel-field-full">
            <label class="field-label">API 密钥</label>
            <div class="dsh-key-input-wrap">
              <input class="input" type="password" data-field="apiKey" value="" placeholder="${escapeHtml(keyPlaceholder)}" autocomplete="off" />
              <button class="btn btn-ghost btn-sm" type="button" data-toggle-key title="显示/隐藏">👁</button>
              ${ch.apiKeySource === 'panel' ? '<button class="btn btn-ghost btn-sm" type="button" data-clear-key title="清除已保存密钥">清空密钥</button>' : ''}
            </div>
          </div>
          <div class="dsh-channel-field dsh-channel-field-full">
            <div class="dsh-model-catalog-head">
              <label class="field-label" style="margin:0">模型目录（逗号分隔，首项为默认模型）</label>
              <button class="btn btn-ghost btn-sm" type="button" data-probe-models="${escapeHtml(name)}">↻ 获取可用模型</button>
            </div>
            <div class="dsh-model-chips ${mInfo.models?.length ? '' : 'empty'}" data-chips-for="${escapeHtml(name)}">${mInfo.models?.length ? '' : '点击「↻ 获取可用模型」拉取可用模型'}</div>
            <input class="input mt-8" data-field="models" value="${escapeHtml(modelsText)}" placeholder="DeepSeek-V4.1-Flash" />
          </div>
        </div>
        <div class="dsh-channel-foot">
          <span class="dsh-channel-status">${escapeHtml(remoteHint)}</span>
          <div class="collapsible-actions">
            <button class="btn btn-primary btn-sm" type="button" data-save-channel="${escapeHtml(name)}">💾 保存配置</button>
          </div>
        </div>
      </div>`;
  }).join('');

  // 初始化每个通道的远程/已知模型快捷标签
  entries.forEach(([name]) => {
    const card = wrap.querySelector(`.dsh-channel-card[data-channel="${CSS.escape(name)}"]`);
    const known = modelMeta[name]?.models || [];
    if (card && known.length) {
      renderProbedModelChips(
        card.querySelector(`[data-chips-for="${CSS.escape(name)}"]`),
        card.querySelector('[data-field="models"]'),
        known
      );
    }
  });

  wrap.querySelectorAll('[data-probe-models]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.dsh-channel-card');
      const channel = btn.dataset.probeModels;
      if (!card || !channel) return;
      void probeModelsForFields({
        channel,
        baseURL: card.querySelector('[data-field="baseURL"]')?.value?.trim() || '',
        apiKey: card.querySelector('[data-field="apiKey"]')?.value?.trim() || '',
        apiKeyEnv: card.querySelector('[data-field="apiKeyEnv"]')?.value?.trim() || '',
        protocol: card.querySelector('[data-field="protocol"]')?.value || 'openai-chat',
        chipsWrap: card.querySelector('[data-chips-for]'),
        modelsInput: card.querySelector('[data-field="models"]'),
        btn,
      });
    });
  });

  wrap.querySelectorAll('[data-toggle-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = btn.closest('.dsh-key-input-wrap')?.querySelector('[data-field="apiKey"]');
      if (!input) return;
      input.type = input.type === 'password' ? 'text' : 'password';
    });
  });

  wrap.querySelectorAll('[data-clear-key]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = btn.closest('.dsh-channel-card');
      const channel = card?.dataset?.channel;
      if (!channel) return;
      try {
        await api('/api/dsh/channels', {
          method: 'PUT',
          body: JSON.stringify({ channel, clearApiKey: true }),
        });
        toast(`已清空 ${channel} 的已保存 API Key`, 'ok');
        await Promise.all([loadDshChannels(), loadDshModels(true), loadHealth(true)]);
      } catch (err) {
        toast(`清空失败：${err.message}`, 'error');
      }
    });
  });

  wrap.querySelectorAll('[data-save-channel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = btn.closest('.dsh-channel-card');
      const channel = btn.dataset.saveChannel;
      if (!card || !channel) return;
      const displayName = card.querySelector('[data-field="displayName"]')?.value?.trim() || '';
      const protocol = card.querySelector('[data-field="protocol"]')?.value || 'openai-chat';
      const baseURL = card.querySelector('[data-field="baseURL"]')?.value?.trim() || '';
      const apiKeyEnv = card.querySelector('[data-field="apiKeyEnv"]')?.value?.trim() || '';
      const apiKey = card.querySelector('[data-field="apiKey"]')?.value?.trim() || '';
      const models = card.querySelector('[data-field="models"]')?.value || '';
      const payload = { channel, displayName, protocol, baseURL, apiKeyEnv, models };
      if (apiKey) payload.apiKey = apiKey;
      try {
        await api('/api/dsh/channels', {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        toast(`已保存 dsh 通道 ${channel} 配置`, 'ok');
        await Promise.all([loadDshModels(true), loadHealth(true)]);
        await loadDshChannels();
      } catch (err) {
        toast(`保存失败：${err.message}`, 'error');
      }
    });
  });

  wrap.querySelectorAll('[data-reset-channel], [data-del-channel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const channel = btn.dataset.resetChannel || btn.dataset.delChannel;
      if (!channel) return;
      try {
        await api('/api/dsh/channels', {
          method: 'DELETE',
          body: JSON.stringify({ channel }),
        });
        toast(`已重置/移除通道 ${channel}`, 'ok');
        await Promise.all([loadDshModels(true), loadHealth(true)]);
        await loadDshChannels();
      } catch (err) {
        toast(`操作失败：${err.message}`, 'error');
      }
    });
  });
}

async function submitNewDshChannel() {
  const channel = $('inputNewChannelName')?.value?.trim() || '';
  const displayName = $('inputNewChannelDisplayName')?.value?.trim() || '';
  const protocol = $('inputNewChannelProtocol')?.value || 'openai-chat';
  const baseURL = $('inputNewChannelBaseUrl')?.value?.trim() || '';
  const apiKey = $('inputNewChannelApiKey')?.value?.trim() || '';
  const apiKeyEnv = $('inputNewChannelApiKeyEnv')?.value?.trim() || '';
  const models = $('inputNewChannelModels')?.value || '';
  if (!channel) {
    toast('请填写 Provider ID（通道标识）', 'error');
    return;
  }
  const payload = { channel, displayName, protocol, baseURL, models };
  if (apiKeyEnv) payload.apiKeyEnv = apiKeyEnv;
  if (apiKey) payload.apiKey = apiKey;
  try {
    await api('/api/dsh/channels', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    if ($('inputNewChannelName')) $('inputNewChannelName').value = '';
    if ($('inputNewChannelDisplayName')) $('inputNewChannelDisplayName').value = '';
    if ($('inputNewChannelBaseUrl')) $('inputNewChannelBaseUrl').value = '';
    if ($('inputNewChannelApiKey')) $('inputNewChannelApiKey').value = '';
    if ($('inputNewChannelApiKeyEnv')) $('inputNewChannelApiKeyEnv').value = '';
    if ($('inputNewChannelModels')) $('inputNewChannelModels').value = '';
    if ($('newChannelProbedModels')) {
      $('newChannelProbedModels').classList.add('empty');
      $('newChannelProbedModels').textContent = '点击「↻ 获取可用模型」从接口拉取，或直接在下方输入模型 ID';
    }
    toast(`已新增 dsh 通道 ${channel}`, 'ok');
    await Promise.all([loadDshModels(true), loadHealth(true)]);
    await loadDshChannels();
  } catch (err) {
    toast(`新增通道失败：${err.message}`, 'error');
  }
}

function bindProviderAndDiffEvents() {
  $('btnOpenProviders')?.addEventListener('click', () => {
    openModal('modalProviders');
    void Promise.all([loadProviders({ includeHealth: true }), loadDshChannels()]);
  });
  $('btnProbeAllProviders')?.addEventListener('click', () => {
    void Promise.all([
      loadProviders({ includeHealth: true, refresh: true }),
      loadDshModels(true).then(() => loadDshChannels()),
    ]);
  });
  $('btnRefreshDshChannels')?.addEventListener('click', () => {
    void loadDshModels(true).then(() => loadDshChannels());
  });
  $('btnToggleNewChannelKey')?.addEventListener('click', () => {
    const input = $('inputNewChannelApiKey');
    if (input) input.type = input.type === 'password' ? 'text' : 'password';
  });
  $('btnProbeNewChannelModels')?.addEventListener('click', (e) => {
    void probeModelsForFields({
      baseURL: $('inputNewChannelBaseUrl')?.value?.trim() || '',
      apiKey: $('inputNewChannelApiKey')?.value?.trim() || '',
      apiKeyEnv: $('inputNewChannelApiKeyEnv')?.value?.trim() || '',
      protocol: $('inputNewChannelProtocol')?.value || 'openai-chat',
      chipsWrap: $('newChannelProbedModels'),
      modelsInput: $('inputNewChannelModels'),
      btn: e.currentTarget,
    });
  });
  $('btnAddDshChannel')?.addEventListener('click', () => {
    void submitNewDshChannel();
  });
  $('btnAddCustomProvider')?.addEventListener('click', () => {
    void submitCustomProvider();
  });
  $('btnRefreshUnifiedDiff')?.addEventListener('click', () => {
    setPanelCollapsed('diffReviewCard', false);
    void loadUnifiedDiff();
  });
  $('btnCopyDiffAnnotations')?.addEventListener('click', () => {
    const md = buildDiffAnnotationsMarkdown();
    if (md) void copyText(md, '行级审查批注');
  });
  $('btnClearDiffAnnotations')?.addEventListener('click', () => {
    state.diffAnnotations = [];
    renderDiffAnnotationsBar();
  });
  $('btnSendDiffAnnotations')?.addEventListener('click', () => {
    const md = buildDiffAnnotationsMarkdown();
    if (!md) return;
    const sel = $('diffReworkTaskSelect');
    const opt = sel?.selectedOptions?.[0];
    const taskId = opt?.value || '';
    const sessionId = opt?.dataset?.session || '';
    if (!taskId) {
      void copyText(md, '行级审查批注');
      return;
    }
    state.pendingFeedbackTask = { taskId, sessionId };
    $('feedbackModalTitle').textContent = `${taskId} 行级 Diff 批注返工${sessionId ? `（续接 ${sessionId.slice(0, 18)}...）` : ''}`;
    $('inputFeedbackText').value = md;
    openModal('modalFeedback');
  });
}

/* ==================== 可折叠配置面板与概览收起 ==================== */

const COLLAPSE_STORAGE_KEY = 'req_pipeline_collapsed_panels';
const OVERVIEW_STORAGE_KEY = 'req_pipeline_overview_collapsed';

function loadCollapsedPanelSet() {
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedPanelSet(set) {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage quota errors
  }
}

function setPanelCollapsed(panelId, collapsed) {
  const panel = $(panelId);
  if (!panel) return;
  panel.classList.toggle('is-collapsed', collapsed);
  const toggle = panel.querySelector(`[data-collapse-target="${panelId}"]`);
  if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  const set = loadCollapsedPanelSet();
  if (collapsed) set.add(panelId);
  else set.delete(panelId);
  saveCollapsedPanelSet(set);
}

function setOverviewCollapsed(collapsed) {
  const wb = $('reqWorkbench');
  const btn = $('btnToggleOverview');
  if (wb) wb.classList.toggle('overview-collapsed', collapsed);
  if (btn) {
    btn.textContent = collapsed ? '▸ 展开概览' : '▾ 收起概览';
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  try {
    localStorage.setItem(OVERVIEW_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore
  }
}

function updateRunnerConfigSummary() {
  const el = $('runnerConfigSummary');
  if (!el) return;
  const provider = resolveProviderValue('runProvider', 'runProviderCustom') || 'compc';
  const model = resolveModelControl('runDshModel', 'runDshModelCustom') || '默认模型';
  const idle = $('runIdleTimeout')?.value || DEFAULT_IDLE_TIMEOUT_SECONDS;
  const hard = $('runHardTimeout')?.value || DEFAULT_HARD_TIMEOUT_SECONDS;
  const agyMin = $('runAgyTimeoutMinutes')?.value || DEFAULT_AGY_TIMEOUT_MINUTES;
  const parallel = $('runMaxParallelTasks')?.value || '1';
  el.textContent = `${provider} / ${model} · dsh ${idle}s/${hard}s · agy ${agyMin}m · 并行 ${parallel}`;
}

function bindCollapsiblePanels() {
  const saved = loadCollapsedPanelSet();
  document.querySelectorAll('[data-collapse-target]').forEach((btn) => {
    const targetId = btn.dataset.collapseTarget;
    if (saved.has(targetId)) setPanelCollapsed(targetId, true);
    btn.addEventListener('click', () => {
      const panel = $(targetId);
      if (!panel) return;
      setPanelCollapsed(targetId, !panel.classList.contains('is-collapsed'));
    });
  });

  try {
    if (localStorage.getItem(OVERVIEW_STORAGE_KEY) === '1') {
      setOverviewCollapsed(true);
    }
  } catch {
    // ignore
  }
  $('btnToggleOverview')?.addEventListener('click', () => {
    const wb = $('reqWorkbench');
    setOverviewCollapsed(!wb?.classList.contains('overview-collapsed'));
  });

  ['runProvider', 'runProviderCustom', 'runDshModel', 'runIdleTimeout', 'runHardTimeout', 'runAgyTimeoutMinutes', 'runMaxParallelTasks'].forEach((id) => {
    $(id)?.addEventListener('change', updateRunnerConfigSummary);
    $(id)?.addEventListener('input', updateRunnerConfigSummary);
  });
  updateRunnerConfigSummary();
}

(async function init() {
  bindEvents();
  bindProviderAndDiffEvents();
  bindCollapsiblePanels();
  setInterval(() => {
    if (state.pipeline) updatePipelineMeta();
  }, 1000);
  await Promise.all([loadHealth(), initWorkspaces(), loadDshModels(), loadProviders()]);
  await syncServerInstanceMeta();
})();
