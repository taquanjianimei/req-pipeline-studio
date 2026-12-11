import { GenericCliProvider } from './generic-cli.mjs';

/**
 * Anthropic Claude Code CLI 适配器
 *
 * 默认调用 `claude -p <prompt> --output-format stream-json --verbose`
 * 可通过环境变量 CLAUDE_BIN 覆盖可执行文件路径。
 */
export function parseClaudeStreamLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const sessionId = typeof obj.session_id === 'string' && obj.session_id.trim()
    ? obj.session_id.trim()
    : undefined;

  if (obj.type === 'system' && obj.subtype === 'init') {
    return {
      level: 'muted',
      kind: 'init',
      text: `Claude 会话已初始化${obj.model ? ` (${obj.model})` : ''}`,
      sessionId,
    };
  }

  if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
    const texts = [];
    const tools = [];
    for (const block of obj.message.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      } else if (block?.type === 'tool_use' && block.name) {
        tools.push(block.name);
      }
    }
    if (texts.length > 0) {
      const fullText = texts.join('\n');
      return {
        level: 'info',
        kind: 'assistant',
        text: fullText.slice(0, 500),
        // 预览截断只影响展示，finalText 必须拿到完整正文。
        fullText,
        sessionId,
      };
    }
    if (tools.length > 0) {
      return {
        level: 'muted',
        kind: 'tool_use',
        text: `调用工具: ${tools.join(', ')}`,
        sessionId,
      };
    }
    return null;
  }

  if (obj.type === 'result') {
    const isError = obj.is_error === true || obj.subtype === 'error_during_execution';
    const text = typeof obj.result === 'string' ? obj.result.trim() : '';
    const usage = obj.usage && typeof obj.usage === 'object'
      ? {
          inputTokens: Number(obj.usage.input_tokens || 0),
          outputTokens: Number(obj.usage.output_tokens || 0),
        }
      : undefined;
    return {
      level: isError ? 'error' : 'success',
      kind: 'result',
      text: text || (isError ? 'Claude 执行失败' : 'Claude 执行完成'),
      fullText: text,
      sessionId,
      usage,
    };
  }

  if (obj.type === 'error' || obj.error) {
    const msg = typeof obj.error === 'string' ? obj.error : (obj.error?.message || obj.message || 'Claude 错误');
    return { level: 'error', kind: 'error', text: String(msg), sessionId };
  }

  return null;
}

export function buildClaudeArgs(prompt, options = {}) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
  const model = options.model || options.claudeModel || '';
  const mode = options.mode || options.permissionMode || '';
  const sessionId = options.sessionId || '';

  if (model) args.push('--model', String(model));
  if (sessionId) args.push('--resume', String(sessionId));

  if (mode === 'dangerously-skip-permissions' || mode === 'danger-full-access' || mode === 'yolo') {
    args.push('--dangerously-skip-permissions');
  } else if (mode === 'plan' || mode === 'acceptEdits' || mode === 'accept-edits' || mode === 'default') {
    args.push('--permission-mode', mode === 'accept-edits' ? 'acceptEdits' : mode);
  }

  return args;
}

export class ClaudeCodeProvider extends GenericCliProvider {
  constructor() {
    super({
      id: 'claude',
      name: 'Claude Code CLI',
      command: 'claude',
      envBinKey: 'CLAUDE_BIN',
      versionArgs: ['--version'],
      buildArgs: buildClaudeArgs,
      parseLine: parseClaudeStreamLine,
      capabilities: {
        supportsResume: true,
        supportsEffort: false,
        supportsModelList: false,
        supportsPermissions: true,
        streamFormat: 'stream-json',
      },
    });
  }
}
