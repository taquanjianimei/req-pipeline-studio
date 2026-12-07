import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'req-panel-providers-'));
process.env.PIPELINE_PANEL_CONFIG = path.join(tempRoot, 'panel-config.json');

const {
  ProviderRegistry,
  createDefaultProviderRegistry,
  defaultProviderRegistry,
  ClaudeCodeProvider,
  buildClaudeArgs,
  parseClaudeStreamLine,
  CodexProvider,
  buildCodexArgs,
  parseCodexStreamLine,
  GenericCliProvider,
  createCustomCliProvider,
  validateReqConfig,
  createAppServer,
} = await import('../server.mjs');

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

test('defaultProviderRegistry 预注册 agy、dsh、claude、codex 并保持默认阶段路由', () => {
  const list = defaultProviderRegistry.list();
  const ids = list.map((item) => item.id).sort();
  assert.deepEqual(ids, ['agy', 'claude', 'codex', 'dsh']);

  assert.equal(defaultProviderRegistry.resolveForStage('planning').providerId, 'agy');
  assert.equal(defaultProviderRegistry.resolveForStage('verify').providerId, 'agy');
  assert.equal(defaultProviderRegistry.resolveForStage('coding').providerId, 'dsh');
  assert.equal(defaultProviderRegistry.resolveForStage('diagnose').providerId, 'dsh');
});

test('ClaudeCodeProvider 参数构建、stream-json 解析与阶段路由', async () => {
  const args = buildClaudeArgs('plan feature X', {
    model: 'claude-sonnet-4-6',
    mode: 'dangerously-skip-permissions',
    sessionId: 'sess-c1',
  });
  assert.deepEqual(args, [
    '-p', 'plan feature X',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', 'claude-sonnet-4-6',
    '--resume', 'sess-c1',
    '--dangerously-skip-permissions',
  ]);

  const evAssistant = parseClaudeStreamLine(JSON.stringify({
    type: 'assistant',
    session_id: 'sess-c1',
    message: { content: [{ type: 'text', text: 'Plan ready.' }] },
  }));
  assert.equal(evAssistant.kind, 'assistant');
  assert.equal(evAssistant.sessionId, 'sess-c1');
  assert.equal(evAssistant.text, 'Plan ready.');

  const evResult = parseClaudeStreamLine(JSON.stringify({
    type: 'result',
    session_id: 'sess-c1',
    result: 'All done',
    usage: { input_tokens: 120, output_tokens: 45 },
  }));
  assert.equal(evResult.level, 'success');
  assert.deepEqual(evResult.usage, { inputTokens: 120, outputTokens: 45 });

  // 端到端 mock CLI 探活与运行
  const mockClaude = path.join(tempRoot, 'mock-claude.mjs');
  await fs.writeFile(
    mockClaude,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sid-9', model: 'sonnet' }));
console.log(JSON.stringify({ type: 'result', session_id: 'claude-sid-9', result: 'claude ok' }));
`,
    'utf8',
  );
  await fs.chmod(mockClaude, 0o755);

  const prevBin = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = mockClaude;
  try {
    const provider = new ClaudeCodeProvider();
    const health = await provider.health();
    assert.equal(health.available, true);
    assert.equal(health.version, '2.1.0');

    const events = [];
    const res = await provider.spawn({
      workDir: tempRoot,
      prompt: 'check',
      onEvent: (ev) => events.push(ev),
    }).promise;
    assert.equal(res.ok, true);
    assert.equal(res.sessionId, 'claude-sid-9');
    assert.equal(events.length, 2);
    assert.equal(events[0].source, 'claude');
  } finally {
    if (prevBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prevBin;
  }
});

test('CodexProvider 参数构建、JSONL 解析与端到端 mock 运行', async () => {
  const freshArgs = buildCodexArgs('implement T01', {
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'plan',
  });
  assert.deepEqual(freshArgs, [
    'exec', '--json',
    '-m', 'gpt-5.4',
    '-c', 'model_reasoning_effort="high"',
    '--sandbox', 'read-only',
    'implement T01',
  ]);

  const resumeArgs = buildCodexArgs('fix lint', { sessionId: 'thr-88', mode: 'yolo' });
  assert.deepEqual(resumeArgs, [
    'exec', 'resume', 'thr-88', '--json',
    '--dangerously-bypass-approvals-and-sandbox',
    'fix lint',
  ]);

  const evTurn = parseCodexStreamLine(JSON.stringify({
    type: 'turn.completed',
    thread_id: 'thr-88',
    usage: { input_tokens: 300, output_tokens: 80 },
  }));
  assert.equal(evTurn.level, 'success');
  assert.equal(evTurn.sessionId, 'thr-88');
  assert.deepEqual(evTurn.usage, { inputTokens: 300, outputTokens: 80 });

  const mockCodex = path.join(tempRoot, 'mock-codex.mjs');
  await fs.writeFile(
    mockCodex,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.98.0'); process.exit(0); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thr-7' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
`,
    'utf8',
  );
  await fs.chmod(mockCodex, 0o755);

  const prevBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = mockCodex;
  try {
    const provider = new CodexProvider();
    const health = await provider.health();
    assert.equal(health.available, true);
    assert.equal(health.version, '0.98.0');

    const res = await provider.spawn({ workDir: tempRoot, prompt: 'hello' }).promise;
    assert.equal(res.ok, true);
    assert.equal(res.sessionId, 'codex-thr-7');
    assert.match(res.finalText, /codex done/);
  } finally {
    if (prevBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevBin;
  }
});

test('自定义 CLI 适配器模板与 /api/providers 增删查路由', async () => {
  const mockCustom = path.join(tempRoot, 'mock-custom.mjs');
  await fs.writeFile(
    mockCustom,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('custom-agent 3.0.1'); process.exit(0); }
console.log(JSON.stringify({ session_id: 'cust-1', text: 'custom ok: ' + process.argv.slice(2).join(' ') }));
`,
    'utf8',
  );
  await fs.chmod(mockCustom, 0o755);

  const customProvider = createCustomCliProvider({
    id: 'opencode',
    name: 'OpenCode Custom',
    command: mockCustom,
    argsTemplate: ['run', '--model', '{{model}}', '--prompt', '{{prompt}}'],
    streamFormat: 'jsonl',
  });
  const runRes = await customProvider.spawn({
    workDir: tempRoot,
    prompt: 'hi',
    options: { model: '' }, // 空模型应自动省略 --model 标志对
  }).promise;
  assert.equal(runRes.ok, true);
  assert.equal(runRes.sessionId, 'cust-1');
  assert.ok(!runRes.finalText.includes('--model'), '空占位符对应的 flag 应被省略');

  const registry = createDefaultProviderRegistry();
  const server = createAppServer({ registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 注册自定义适配器
    const addRes = await fetch(`${base}/api/providers/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        id: 'my-local-agent',
        name: 'My Local Agent',
        command: mockCustom,
        argsTemplate: ['--prompt', '{{prompt}}'],
        streamFormat: 'jsonl',
      }),
    });
    assert.equal(addRes.status, 200);
    const addData = await addRes.json();
    assert.equal(addData.ok, true);
    assert.ok(addData.providers.some((p) => p.id === 'my-local-agent'));

    // 禁止覆盖内置 Provider
    const conflictRes = await fetch(`${base}/api/providers/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ id: 'codex', command: mockCustom }),
    });
    assert.equal(conflictRes.status, 400);

    // 查询路由
    const listRes = await fetch(`${base}/api/providers`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.ok(listData.providers.some((p) => p.id === 'my-local-agent'));

    // 校验阶段路由指向自定义适配器
    const reqCfg = validateReqConfig({
      stages: { verify: { provider: 'my-local-agent', model: 'fast' } },
    });
    assert.equal(registry.resolveForStage('verify', reqCfg).providerId, 'my-local-agent');

    // 注销自定义适配器
    const delRes = await fetch(`${base}/api/providers/custom`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ id: 'my-local-agent' }),
    });
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.removed, true);
    assert.ok(!delData.providers.some((p) => p.id === 'my-local-agent'));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GenericCliProvider 基础能力与 GET /api/health 兼容校验', async () => {
  const provider = new GenericCliProvider({
    id: 'echo-test',
    command: process.execPath,
    versionArgs: ['-v'],
    buildArgs: (prompt) => ['-e', `console.log(${JSON.stringify(prompt)})`],
  });
  const res = await provider.spawn({ workDir: tempRoot, prompt: 'ping-generic' }).promise;
  assert.equal(res.ok, true);
  assert.equal(res.finalText, 'ping-generic');

  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const data = await healthRes.json();
    assert.equal(data.ok, true);
    assert.deepEqual(data.providers.map((p) => p.id).sort(), ['agy', 'claude', 'codex', 'dsh']);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

import { parseUnifiedDiff } from '../src/workspace/git.mjs';

test('parseUnifiedDiff 解析文件增删统计与行号映射', () => {
  const sample = [
    'diff --git a/src/demo.mjs b/src/demo.mjs',
    'index 1111111..2222222 100644',
    '--- a/src/demo.mjs',
    '+++ b/src/demo.mjs',
    '@@ -10,3 +10,4 @@ function demo() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' return a + b;',
  ].join('\n');
  const files = parseUnifiedDiff(sample);
  assert.equal(files.length, 1);
  assert.equal(files[0].file, 'src/demo.mjs');
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 1);
  assert.equal(files[0].hunks[0].lines[2].type, 'add');
  assert.equal(files[0].hunks[0].lines[2].newLine, 11);
});

test('GET /api/reqs/git-diff 拒绝未注册工作区并返回非 Git 目录空结果', async () => {
  const ws = path.join(tempRoot, 'non-git-ws');
  await fs.mkdir(ws, { recursive: true });
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const blocked = await fetch(`${base}/api/reqs/git-diff?workDir=${encodeURIComponent(ws)}`);
    assert.equal(blocked.status, 403);

    const reg = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ path: ws }),
    });
    assert.equal(reg.status, 200);

    const okRes = await fetch(`${base}/api/reqs/git-diff?workDir=${encodeURIComponent(ws)}`);
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.isGitRepo, false);
    assert.deepEqual(data.files, []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
