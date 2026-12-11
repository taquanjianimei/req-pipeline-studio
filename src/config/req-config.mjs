import fs from 'node:fs/promises';
import {
  AGY_EFFORTS,
  DEFAULT_REQ_CONFIG,
  DSH_EFFORTS,
  DSH_HARD_TIMEOUT_DEFAULT,
  DSH_HARD_TIMEOUT_MAX,
  DSH_IDLE_TIMEOUT_DEFAULT,
  DSH_IDLE_TIMEOUT_MAX,
  DSH_MAX_RESUME_RETRIES_LIMIT,
  DSH_PROVIDER_MODELS,
  PIPELINE_MAX_PARALLEL_TASKS_LIMIT,
  PIPELINE_STAGES,
} from './constants.mjs';
import { createHttpError } from '../infra/http.mjs';
import { isSafeTaskId, resolveInside, writeJsonAtomic } from '../infra/fs-safe.mjs';

export function normalizeConfigString(rawValue, name, { maxLength = 0, allowed = null } = {}) {
  if (rawValue === undefined || rawValue === null) return '';
  if (typeof rawValue !== 'string') {
    throw createHttpError(400, `${name} 必须是字符串`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawValue)) {
    throw createHttpError(400, `${name} 包含非法控制字符`);
  }
  const value = rawValue.trim();
  if (maxLength > 0 && value.length > maxLength) {
    throw createHttpError(400, `${name} 长度不能超过 ${maxLength}`);
  }
  if (allowed && value && !allowed.includes(value)) {
    throw createHttpError(400, `${name} 非法，允许值：${allowed.join(', ')}`);
  }
  return value;
}

export function normalizeConfigInteger(rawValue, name, { min, max } = {}) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return null;
  const normalized = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  const num = typeof normalized === 'number'
    ? normalized
    : (typeof normalized === 'string' && /^\d+$/.test(normalized) ? Number(normalized) : NaN);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw createHttpError(400, `${name} 必须是 ${min}..${max} 的整数`);
  }
  return num;
}

export function normalizeConfigBoolean(rawValue, name, fallback) {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== 'boolean') {
    throw createHttpError(400, `${name} 必须是布尔值`);
  }
  return rawValue;
}

export function canonicalizeDshModel(provider, model) {
  const known = DSH_PROVIDER_MODELS[String(provider || 'compc').toLowerCase()];
  if (!known || !model) return model;
  const lower = String(model).toLowerCase();
  return known.find((name) => name.toLowerCase() === lower) || model;
}

export function normalizeTaskOverride(rawOverride, fallbackProvider) {
  if (!rawOverride || typeof rawOverride !== 'object' || Array.isArray(rawOverride)) {
    throw createHttpError(400, 'taskOverrides 的每项必须是对象');
  }
  const provider = normalizeConfigString(rawOverride.dshProvider, 'taskOverrides.dshProvider', { maxLength: 64 });
  const model = canonicalizeDshModel(
    provider || fallbackProvider,
    normalizeConfigString(rawOverride.dshModel, 'taskOverrides.dshModel', { maxLength: 120 }),
  );
  const dshEffort = normalizeConfigString(rawOverride.dshEffort, 'taskOverrides.dshEffort', { allowed: DSH_EFFORTS });
  return {
    ...(provider ? { dshProvider: provider } : {}),
    ...(model ? { dshModel: model } : {}),
    ...(dshEffort ? { dshEffort } : {}),
  };
}

export function validateTaskOverrides(rawOverrides, defaultProvider) {
  if (rawOverrides === undefined) return {};
  if (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) {
    throw createHttpError(400, 'taskOverrides 必须是对象');
  }
  const overrides = {};
  for (const [taskId, rawOverride] of Object.entries(rawOverrides)) {
    if (!isSafeTaskId(taskId)) {
      throw createHttpError(400, `taskOverrides 中的 taskId 非法: ${taskId}`);
    }
    const override = normalizeTaskOverride(rawOverride, defaultProvider);
    if (Object.keys(override).length > 0) overrides[taskId] = override;
  }
  return overrides;
}

/**
 * 校验可选的阶段路由配置：
 * stages: { planning?: { provider, model?, effort?, channel?, mode? }, ... }
 */
export function validateStageRouting(rawStages) {
  if (rawStages === undefined || rawStages === null) return {};
  if (typeof rawStages !== 'object' || Array.isArray(rawStages)) {
    throw createHttpError(400, 'stages 必须是对象');
  }
  const stages = {};
  for (const [stageName, rawSpec] of Object.entries(rawStages)) {
    if (!PIPELINE_STAGES.includes(stageName)) {
      throw createHttpError(400, `stages 包含未知阶段: ${stageName}，允许值：${PIPELINE_STAGES.join(', ')}`);
    }
    if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
      throw createHttpError(400, `stages.${stageName} 必须是对象`);
    }
    const provider = normalizeConfigString(rawSpec.provider, `stages.${stageName}.provider`, { maxLength: 64 });
    const channel = normalizeConfigString(rawSpec.channel, `stages.${stageName}.channel`, { maxLength: 64 });
    const model = normalizeConfigString(rawSpec.model, `stages.${stageName}.model`, { maxLength: 120 });
    const effort = normalizeConfigString(rawSpec.effort, `stages.${stageName}.effort`, { maxLength: 32 });
    const mode = normalizeConfigString(rawSpec.mode, `stages.${stageName}.mode`, { maxLength: 64 });
    const entry = {
      ...(provider ? { provider } : {}),
      ...(channel ? { channel } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
    };
    if (Object.keys(entry).length > 0) stages[stageName] = entry;
  }
  return stages;
}

export function validateGlobList(raw, field) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw createHttpError(400, `${field} 必须是字符串数组`);
  return raw.map((item, index) => {
    const normalized = normalizeConfigString(item, `${field}[${index}]`, { maxLength: 240 });
    if (!normalized) throw createHttpError(400, `${field}[${index}] 不能为空`);
    return normalized;
  });
}

export function validateReqConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createHttpError(400, 'advancedConfig 必须是对象');
  }
  const dshProvider = normalizeConfigString(input.dshProvider, 'dshProvider', { maxLength: 64 });
  const stages = validateStageRouting(input.stages);
  const config = {
    agyModel: normalizeConfigString(input.agyModel, 'agyModel', { maxLength: 120 }),
    agyEffort: normalizeConfigString(input.agyEffort, 'agyEffort', { allowed: AGY_EFFORTS }),
    dshProvider,
    dshModel: normalizeConfigString(input.dshModel, 'dshModel', { maxLength: 120 }),
    dshEffort: normalizeConfigString(input.dshEffort, 'dshEffort', { allowed: DSH_EFFORTS }),
    dshIdleTimeoutSeconds: normalizeConfigInteger(input.dshIdleTimeoutSeconds, 'dshIdleTimeoutSeconds', { min: 1, max: DSH_IDLE_TIMEOUT_MAX }),
    dshHardTimeoutSeconds: normalizeConfigInteger(input.dshHardTimeoutSeconds, 'dshHardTimeoutSeconds', { min: 1, max: DSH_HARD_TIMEOUT_MAX }),
    dshMaxResumeRetries: normalizeConfigInteger(input.dshMaxResumeRetries, 'dshMaxResumeRetries', { min: 0, max: DSH_MAX_RESUME_RETRIES_LIMIT }),
    agyTimeoutMinutes: normalizeConfigInteger(input.agyTimeoutMinutes, 'agyTimeoutMinutes', { min: 1, max: 120 }),
    agyMaxRetries: normalizeConfigInteger(input.agyMaxRetries, 'agyMaxRetries', { min: 0, max: 2 }),
    taskOverrides: validateTaskOverrides(input.taskOverrides, dshProvider || 'compc'),
    autoSelfHeal: normalizeConfigBoolean(input.autoSelfHeal, 'autoSelfHeal', true),
    selfHealResumeMode: normalizeConfigString(input.selfHealResumeMode, 'selfHealResumeMode', { allowed: ['auto', 'confirm'] }) || 'auto',
    maxParallelTasks: normalizeConfigInteger(input.maxParallelTasks, 'maxParallelTasks', { min: 1, max: PIPELINE_MAX_PARALLEL_TASKS_LIMIT }),
    scopeEnforcement: normalizeConfigString(input.scopeEnforcement, 'scopeEnforcement', { allowed: ['warn', 'strict'] }) || 'warn',
    scopeIgnoreGlobs: validateGlobList(input.scopeIgnoreGlobs, 'scopeIgnoreGlobs'),
    ...(Object.keys(stages).length > 0 ? { stages } : {}),
  };
  const effectiveIdle = config.dshIdleTimeoutSeconds ?? DSH_IDLE_TIMEOUT_DEFAULT;
  const effectiveHard = config.dshHardTimeoutSeconds ?? DSH_HARD_TIMEOUT_DEFAULT;
  if (effectiveHard < effectiveIdle) {
    throw createHttpError(400, 'hardTimeoutSeconds 必须大于或等于 idleTimeoutSeconds');
  }
  return config;
}

export function validateDshOptions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const provider = normalizeConfigString(opts.provider, 'provider', { maxLength: 64 });
  return {
    provider,
    model: canonicalizeDshModel(provider, normalizeConfigString(opts.model, 'model', { maxLength: 120 })),
    dshEffort: normalizeConfigString(opts.dshEffort, 'dshEffort', { allowed: DSH_EFFORTS }),
  };
}

export function resolveEffectiveTaskDsh(reqConfig, taskId, explicit = {}) {
  const config = reqConfig && typeof reqConfig === 'object' && !Array.isArray(reqConfig) ? reqConfig : {};
  const overrides = config.taskOverrides;
  const taskOverride = overrides && typeof overrides === 'object' && !Array.isArray(overrides)
    ? overrides[taskId]
    : undefined;
  const override = taskOverride && typeof taskOverride === 'object' && !Array.isArray(taskOverride)
    ? taskOverride
    : {};
  const pick = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
  const configuredProvider = pick(explicit.provider, override.dshProvider, config.dshProvider);
  const provider = configuredProvider || 'compc';
  const model = canonicalizeDshModel(provider, pick(explicit.model, override.dshModel, config.dshModel));
  const dshEffort = pick(explicit.dshEffort, override.dshEffort, config.dshEffort);
  return {
    provider,
    model: model || DSH_PROVIDER_MODELS[provider.toLowerCase()]?.[0] || '',
    dshEffort,
    overridden: Boolean(override.dshProvider || override.dshModel || override.dshEffort),
    dshOptions: {
      provider: configuredProvider,
      model,
      dshEffort,
    },
  };
}

export function toEffectiveDshView(resolved) {
  return {
    provider: resolved.provider,
    model: resolved.model,
    dshEffort: resolved.dshEffort,
    overridden: resolved.overridden,
  };
}

export async function readReqConfig(reqRoot) {
  const configPath = resolveInside(reqRoot, 'req-config.json');
  try {
    return validateReqConfig(JSON.parse(await fs.readFile(configPath, 'utf8')));
  } catch {
    return { ...DEFAULT_REQ_CONFIG };
  }
}

export async function writeReqConfigAtomic(reqRoot, config) {
  const normalized = validateReqConfig(config);
  await writeJsonAtomic(resolveInside(reqRoot, 'req-config.json'), normalized);
  return normalized;
}
