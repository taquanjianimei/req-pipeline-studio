import { createHttpError } from '../infra/http.mjs';

/**
 * 统一 Agent Provider 契约层
 *
 * 所有编码 / 规划 / 验收 / 诊断代理实现该接口后，编排层即可通过 ProviderRegistry
 * 按阶段动态路由，而无需在 pipeline.mjs 中硬编码具体 CLI 的参数与日志解析逻辑。
 */

export function normalizeAgentEvent(source, event = {}) {
  return {
    source: event.source || source || 'agent',
    level: event.level || 'info',
    kind: event.kind || 'log',
    text: typeof event.text === 'string' ? event.text : '',
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.usage ? { usage: event.usage } : {}),
    ...(event.raw !== undefined ? { raw: event.raw } : {}),
  };
}

export function normalizeAgentResult(result = {}) {
  return {
    ok: result.ok === true,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : (result.ok ? 0 : 1),
    timedOut: result.timedOut === true,
    timeoutKind: result.timeoutKind || (result.timedOut ? 'hard' : null),
    killedByUser: result.killedByUser === true,
    sessionId: result.sessionId || result.conversationId || null,
    finalText: typeof result.finalText === 'string'
      ? result.finalText
      : (typeof result.text === 'string' ? result.text : ''),
    usage: result.usage || null,
    error: result.error || null,
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  };
}

export class BaseAgentProvider {
  /**
   * @param {object} meta
   * @param {string} meta.id 唯一标识（如 'agy' | 'dsh' | 'claude-code' | 'codex'）
   * @param {string} [meta.name] 展示名称
   * @param {object} [meta.capabilities] 能力声明
   */
  constructor({ id, name = id, capabilities = {} }) {
    if (!id || typeof id !== 'string') {
      throw new Error('Provider id 必须是非空字符串');
    }
    this.id = id;
    this.name = name;
    this.capabilities = {
      supportsResume: false,
      supportsEffort: false,
      supportsModelList: false,
      supportsPermissions: false,
      streamFormat: 'text',
      ...capabilities,
    };
  }

  /** @returns {Promise<{ available: boolean, binPath: string|null, version: string|null, error: string|null }>} */
  async health() {
    throw new Error(`Provider(${this.id}).health() 未实现`);
  }

  /** @returns {Promise<{ providers: Record<string, { models: string[], remoteError?: string }> }>} */
  async listModels() {
    return { providers: {} };
  }

  validateOptions(options = {}) {
    const normalized = options && typeof options === 'object' ? { ...options } : {};
    const hasEffort = typeof normalized.effort === 'string' && normalized.effort.trim() !== '';
    if (hasEffort && !this.capabilities.supportsEffort) {
      throw createHttpError(400, `Provider(${this.id}) 不支持 effort 配置`);
    }
    const hasMode = typeof normalized.mode === 'string' && normalized.mode.trim() !== '';
    if (hasMode && !this.capabilities.supportsPermissions) {
      throw createHttpError(400, `Provider(${this.id}) 不支持权限模式配置`);
    }
    return normalized;
  }

  /**
   * 拉起单次代理执行，返回统一句柄：
   * { pid, kill(): Promise<void>, promise: Promise<AgentRunResult> }
   */
  spawn() {
    throw new Error(`Provider(${this.id}).spawn() 未实现`);
  }
}
