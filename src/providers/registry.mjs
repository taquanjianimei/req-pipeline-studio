import { BaseAgentProvider } from './contract.mjs';
import { AgyProvider } from './agy.mjs';
import { DshProvider } from './dsh.mjs';
import { ClaudeCodeProvider } from './claude.mjs';
import { CodexProvider } from './codex.mjs';
import { createCustomCliProvider, registerCustomProviders } from './custom.mjs';
import { createHttpError } from '../infra/http.mjs';

const DEFAULT_STAGE_PROVIDER = {
  planning: 'agy',
  verify: 'agy',
  coding: 'dsh',
  diagnose: 'dsh',
};

const BUILTIN_PROVIDER_IDS = new Set(['agy', 'dsh', 'claude', 'codex']);

export class ProviderRegistry {
  constructor() {
    /** @type {Map<string, BaseAgentProvider>} */
    this._providers = new Map();
  }

  register(provider) {
    if (!(provider instanceof BaseAgentProvider)) {
      throw new TypeError('只能注册继承自 BaseAgentProvider 的实例');
    }
    this._providers.set(provider.id, provider);
    return this;
  }

  registerCustom(spec) {
    const provider = createCustomCliProvider(spec);
    if (BUILTIN_PROVIDER_IDS.has(provider.id)) {
      throw createHttpError(400, `不能覆盖内置 Provider: ${provider.id}`);
    }
    this._providers.set(provider.id, provider);
    return provider;
  }

  unregister(id) {
    if (BUILTIN_PROVIDER_IDS.has(id)) {
      throw createHttpError(400, `不能注销内置 Provider: ${id}`);
    }
    return this._providers.delete(id);
  }

  has(id) {
    return this._providers.has(id);
  }

  get(id) {
    const provider = this._providers.get(id);
    if (!provider) {
      throw createHttpError(400, `未注册的 Agent Provider: ${id}`);
    }
    return provider;
  }

  list() {
    return Array.from(this._providers.values()).map((p) => ({
      id: p.id,
      name: p.name,
      builtin: BUILTIN_PROVIDER_IDS.has(p.id),
      capabilities: { ...p.capabilities },
    }));
  }

  async healthAll({ refresh = false } = {}) {
    const entries = await Promise.all(
      Array.from(this._providers.entries()).map(async ([id, provider]) => {
        try {
          return [id, await provider.health({ refresh })];
        } catch (err) {
          return [id, { available: false, binPath: null, version: null, error: err?.message || String(err) }];
        }
      }),
    );
    return Object.fromEntries(entries);
  }

  /**
   * 按阶段解析实际执行的 Provider 与合并后的参数：
   * 优先级：explicitOverride > reqConfig.stages[stage] > 默认阶段映射（agy / dsh）
   */
  resolveForStage(stage, reqConfig = {}, explicit = {}) {
    const stageConfig = reqConfig?.stages?.[stage] && typeof reqConfig.stages[stage] === 'object'
      ? reqConfig.stages[stage]
      : {};
    const providerId = (
      (typeof explicit.providerId === 'string' && explicit.providerId.trim())
      || (typeof stageConfig.provider === 'string' && stageConfig.provider.trim())
      || DEFAULT_STAGE_PROVIDER[stage]
      || 'agy'
    );
    const provider = this.get(providerId);
    return {
      providerId,
      provider,
      stageConfig,
    };
  }
}

export function createDefaultProviderRegistry({ customProviders = [] } = {}) {
  const registry = new ProviderRegistry()
    .register(new AgyProvider())
    .register(new DshProvider())
    .register(new ClaudeCodeProvider())
    .register(new CodexProvider());
  registerCustomProviders(registry, customProviders);
  return registry;
}

export const defaultProviderRegistry = createDefaultProviderRegistry();
