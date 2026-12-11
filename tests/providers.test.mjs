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

test('Provider capabilities 校验：不支持 effort 或权限模式的 provider 拒绝对应选项', async () => {
  const claude = new ClaudeCodeProvider();
  assert.equal(claude.capabilities.supportsEffort, false);
  assert.equal(claude.capabilities.supportsPermissions, true);
  assert.throws(
    () => claude.validateOptions({ effort: 'high' }),
    (err) => err.statusCode === 400 && /effort/.test(err.message),
  );
  assert.deepEqual(claude.validateOptions({ mode: 'plan' }), { mode: 'plan' });

  const textOnly = new GenericCliProvider({
    id: 'text-only',
    command: process.execPath,
    buildArgs: (prompt) => ['-e', `console.log(${JSON.stringify(prompt)})`],
  });
  assert.equal(textOnly.capabilities.supportsPermissions, false);
  assert.throws(
    () => textOnly.validateOptions({ mode: 'plan' }),
    (err) => err.statusCode === 400 && /权限模式/.test(err.message),
  );
  assert.deepEqual(textOnly.validateOptions({ model: 'm1' }), { model: 'm1' });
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

test('dsh 内置通道 compc / wb 支持配置 API Key、模型与环境变量注入', async () => {
  const { buildDshEnv } = await import('../src/providers/dsh.mjs');
  const registry = createDefaultProviderRegistry();
  const server = createAppServer({ registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. 查询默认通道应包含 compc 与 wb
    const getRes = await fetch(`${base}/api/dsh/channels`);
    assert.equal(getRes.status, 200);
    const getData = await getRes.json();
    assert.ok(getData.channels.compc);
    assert.ok(getData.channels.wb);

    // 2. 更新 wb 通道的 API Key 与模型列表
    const putRes = await fetch(`${base}/api/dsh/channels`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        channel: 'wb',
        baseURL: 'http://127.0.0.1:8788/v1',
        apiKeyEnv: 'WB_TEST_API_KEY',
        apiKey: 'sk-wb-secret-9876',
        models: ['deepseek-v4.1-flash', 'deepseek-coder-custom'],
      }),
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.channels.wb.hasApiKey, true);
    assert.equal(putData.channels.wb.apiKeySource, 'panel');
    assert.ok(!JSON.stringify(putData).includes('sk-wb-secret-9876'), '接口不应回传明文 apiKey');
    assert.deepEqual(putData.channels.wb.models, ['deepseek-v4.1-flash', 'deepseek-coder-custom']);

    // 3. buildDshEnv 应自动注入配置好的 API Key
    const env = buildDshEnv('high');
    assert.equal(env.WB_TEST_API_KEY, 'sk-wb-secret-9876');
    assert.equal(env.DSH_REASONING_EFFORT, 'high');

    // 4. DELETE 可恢复默认配置
    const delRes = await fetch(`${base}/api/dsh/channels`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ channel: 'wb' }),
    });
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.channels.wb.apiKeySource, 'none');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/dsh/channels/probe-models 按协议与 API Key 获取远程可用模型列表', async () => {
  const http = await import('node:http');
  let capturedAuth = '';
  const mockGateway = http.createServer((req, res) => {
    capturedAuth = req.headers.authorization || '';
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
  const gwPort = mockGateway.address().port;

  const registry = createDefaultProviderRegistry();
  const server = createAppServer({ registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/api/dsh/channels/probe-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        baseURL: `http://127.0.0.1:${gwPort}/v1`,
        apiKey: 'sk-probe-123',
        protocol: 'openai-chat',
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(capturedAuth, 'Bearer sk-probe-123');
    assert.deepEqual(data.models, ['deepseek-chat', 'deepseek-reasoner']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockGateway.close(resolve));
  }
});

test('Claude assistant/result 事件保留完整 fullText，展示文本截断到 500', () => {
  const longText = 'A'.repeat(900);
  const assistant = parseClaudeStreamLine(JSON.stringify({
    type: 'assistant',
    session_id: 'sid-full-text',
    message: { content: [{ type: 'text', text: longText }] },
  }));
  assert.equal(assistant.kind, 'assistant');
  assert.equal(assistant.sessionId, 'sid-full-text');
  assert.equal(assistant.fullText, longText);
  assert.equal(assistant.text.length, 500);

  const result = parseClaudeStreamLine(JSON.stringify({ type: 'result', result: longText }));
  assert.equal(result.kind, 'result');
  assert.equal(result.fullText, longText);
  assert.equal(result.text, longText);
});

test('GenericCliProvider 只把正文事件累加进 finalText', async () => {
  const lines = [
    { kind: 'init', text: 'INIT 噪声' },
    { kind: 'assistant', text: '正文预览', fullText: '完整正文' },
    { kind: 'tool_use', text: 'TOOL 噪声' },
  ];
  const provider = new GenericCliProvider({
    id: 'final-text-test',
    command: process.execPath,
    buildArgs: () => ['-e', `for (const line of ${JSON.stringify(lines.map((line) => JSON.stringify(line)))}) console.log(line);`],
    parseLine: (line) => JSON.parse(line),
  });
  const res = await provider.spawn({ workDir: tempRoot, prompt: 'ignored' }).promise;
  assert.equal(res.ok, true);
  assert.equal(res.finalText, '完整正文');
});

test('appendTail 只保留尾部并拒绝无限增长', async () => {
  const { appendTail } = await import('../src/providers/generic-cli.mjs');
  const tail = appendTail('a'.repeat(300), 'b', 256);
  assert.equal(tail.length, 256);
  assert.ok(tail.endsWith('b'));
  assert.equal(appendTail('', 'x', 10), 'x');
});

test('dsh: pwsh 不可用（spawn error）时立即收尾，不等待超时', { timeout: 15_000 }, async () => {
  const { runDshProcess } = await import('../src/providers/dsh.mjs');
  const runsDir = path.join(tempRoot, 'dsh-enoent-runs');
  const workDir = path.join(tempRoot, 'dsh-enoent-work');
  await fs.mkdir(runsDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });

  const previousPath = process.env.PATH;
  const events = [];
  process.env.PATH = path.join(tempRoot, 'no-such-pwsh-dir');
  try {
    const startedAt = Date.now();
    const result = await runDshProcess(
      { taskId: 'T01', workDir, logFiles: [] },
      {
        args: ['-NoProfile', '-File', path.join(tempRoot, 'missing-run-dsh.ps1')],
        phase: 'initial',
        idleMs: 1000,
        hardMs: 120_000,
        runsDir,
        emit: (event) => events.push(event),
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3000, `spawn error 应在 3s 内收尾，实际 ${elapsed}ms`);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.timeoutKind, 'none');
    assert.ok(events.some((event) => event.kind === 'spawn_error'), '应记录 spawn_error 事件');
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('registerCustomProviders 不覆盖内置 dsh，单条非法配置跳过', async () => {
  const { registerCustomProviders } = await import('../src/providers/custom.mjs');
  const registry = createDefaultProviderRegistry();
  const originalDsh = registry.get('dsh');
  const registered = registerCustomProviders(registry, [
    { id: 'dsh', command: 'totally-not-dsh' },
    { id: 'broken-without-command' },
    { id: 'ok-agent', command: 'echo' },
  ]);
  assert.deepEqual(registered, ['ok-agent']);
  assert.equal(registry.get('dsh'), originalDsh, '内置 dsh 实例必须保持不变');
});
