import { GenericCliProvider } from './generic-cli.mjs';

/**
 * OpenAI Codex CLI 适配器
 *
 * 默认调用 `codex exec --json <prompt>`（支持 resume 续接）
 * 可通过环境变量 CODEX_BIN 覆盖可执行文件路径。
 */
export function parseCodexStreamLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const sessionId = (typeof obj.thread_id === 'string' && obj.thread_id.trim())
    || (typeof obj.session_id === 'string' && obj.session_id.trim())
    || undefined;

  if (obj.type === 'thread.started') {
    return {
      level: 'muted',
      kind: 'init',
      text: `Codex 会话已启动${sessionId ? ` (${sessionId})` : ''}`,
      sessionId,
    };
  }

  if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
    const item = obj.item;
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      return {
        level: 'info',
        kind: 'assistant',
        text: item.text.trim().slice(0, 500),
        sessionId,
      };
    }
    if (item.type === 'command_execution') {
      const cmd = item.command || '';
      const code = Number.isInteger(item.exit_code) ? ` (exit ${item.exit_code})` : '';
      return {
        level: item.exit_code && item.exit_code !== 0 ? 'warn' : 'muted',
        kind: 'tool_use',
        text: `执行命令: ${String(cmd).slice(0, 160)}${code}`,
        sessionId,
      };
    }
    if (item.type === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
      return {
        level: 'muted',
        kind: 'reasoning',
        text: item.text.trim().slice(0, 260),
        sessionId,
      };
    }
  }

  if (obj.type === 'turn.completed') {
    const usage = obj.usage && typeof obj.usage === 'object'
      ? {
          inputTokens: Number(obj.usage.input_tokens || 0),
          outputTokens: Number(obj.usage.output_tokens || 0),
        }
      : undefined;
    return {
      level: 'success',
      kind: 'result',
      text: 'Codex 轮次完成',
      sessionId,
      usage,
    };
  }

  if (obj.type === 'turn.failed' || obj.type === 'error') {
    const msg = obj.error?.message || obj.message || 'Codex 执行失败';
    return { level: 'error', kind: 'error', text: String(msg), sessionId };
  }

  return null;
}

export function buildCodexArgs(prompt, options = {}) {
  const sessionId = options.sessionId || '';
  const model = options.model || options.codexModel || '';
  const effort = options.effort || '';
  const mode = options.mode || options.permissionMode || '';

  const args = sessionId ? ['exec', 'resume', String(sessionId), '--json'] : ['exec', '--json'];

  if (model) args.push('-m', String(model));
  if (effort) args.push('-c', `model_reasoning_effort="${String(effort)}"`);

  if (mode === 'dangerously-skip-permissions' || mode === 'danger-full-access' || mode === 'yolo') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (mode === 'read-only' || mode === 'plan') {
    args.push('--sandbox', 'read-only');
  } else {
    args.push('--full-auto');
  }

  args.push(prompt);
  return args;
}

export class CodexProvider extends GenericCliProvider {
  constructor() {
    super({
      id: 'codex',
      name: 'OpenAI Codex CLI',
      command: 'codex',
      envBinKey: 'CODEX_BIN',
      versionArgs: ['--version'],
      buildArgs: buildCodexArgs,
      parseLine: parseCodexStreamLine,
      capabilities: {
        supportsResume: true,
        supportsEffort: true,
        supportsModelList: false,
        supportsPermissions: true,
        streamFormat: 'jsonl',
      },
    });
  }
}
