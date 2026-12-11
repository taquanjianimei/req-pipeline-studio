import { GenericCliProvider } from './generic-cli.mjs';
import { createHttpError } from '../infra/http.mjs';

/**
 * 声明式自定义 CLI 适配器工厂
 *
 * 允许用户通过配置对象或 .panel-config.json 的 customProviders 数组接入任意本地 CLI 代理，
 * 无需修改核心代码。
 *
 * 示例配置：
 * {
 *   id: 'opencode',
 *   name: 'OpenCode CLI',
 *   command: 'opencode',
 *   envBinKey: 'OPENCODE_BIN',
 *   versionArgs: ['--version'],
 *   argsTemplate: ['run', '--model', '{{model}}', '{{prompt}}'],
 *   streamFormat: 'jsonl', // 'text' | 'jsonl'
 *   jsonFields: { text: 'text', sessionId: 'session_id', level: 'level' }
 * }
 */

const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;

export function validateCustomProviderSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw createHttpError(400, '自定义 Provider 配置必须是对象');
  }
  const id = typeof spec.id === 'string' ? spec.id.trim() : '';
  if (!SAFE_PROVIDER_ID_RE.test(id)) {
    throw createHttpError(400, `自定义 Provider id 非法: ${id || '(空)'}`);
  }
  const command = typeof spec.command === 'string' ? spec.command.trim() : '';
  if (!command || /[\x00-\x1f\x7f]/.test(command)) {
    throw createHttpError(400, `自定义 Provider(${id}) 的 command 非法`);
  }
  const argsTemplate = Array.isArray(spec.argsTemplate) && spec.argsTemplate.length > 0
    ? spec.argsTemplate.map((a) => String(a))
    : ['{{prompt}}'];
  const versionArgs = Array.isArray(spec.versionArgs) && spec.versionArgs.length > 0
    ? spec.versionArgs.map((a) => String(a))
    : ['--version'];
  const streamFormat = spec.streamFormat === 'jsonl' ? 'jsonl' : 'text';
  const jsonFields = spec.jsonFields && typeof spec.jsonFields === 'object' ? spec.jsonFields : {};

  return {
    id,
    name: typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : id,
    command,
    envBinKey: typeof spec.envBinKey === 'string' ? spec.envBinKey.trim() : '',
    versionArgs,
    argsTemplate,
    streamFormat,
    jsonFields: {
      text: typeof jsonFields.text === 'string' ? jsonFields.text : 'text',
      sessionId: typeof jsonFields.sessionId === 'string' ? jsonFields.sessionId : 'session_id',
      level: typeof jsonFields.level === 'string' ? jsonFields.level : 'level',
    },
    capabilities: {
      supportsResume: argsTemplate.some((t) => t.includes('{{sessionId}}')),
      supportsEffort: argsTemplate.some((t) => t.includes('{{effort}}')),
      supportsModelList: false,
      supportsPermissions: argsTemplate.some((t) => t.includes('{{mode}}')),
      streamFormat,
      isCustom: true,
    },
  };
}

function renderArgsTemplate(template, vars) {
  const out = [];
  for (let i = 0; i < template.length; i += 1) {
    const token = template[i];
    // 处理「--flag {{var}}」：当变量为空时跳过成对的 flag 与占位符，避免传空参数给 CLI
    if (token.startsWith('-') && i + 1 < template.length) {
      const next = template[i + 1];
      const exactMatch = next.match(/^\{\{(\w+)\}\}$/);
      if (exactMatch) {
        const val = vars[exactMatch[1]] ?? '';
        if (!val) {
          i += 1;
          continue;
        }
        out.push(token, String(val));
        i += 1;
        continue;
      }
    }
    const replaced = token.replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars[key] ?? ''));
    if (replaced || !/^\{\{\w+\}\}$/.test(token)) {
      out.push(replaced);
    }
  }
  return out;
}

export function createCustomCliProvider(rawSpec) {
  const spec = validateCustomProviderSpec(rawSpec);
  const parseLine = spec.streamFormat === 'jsonl'
    ? (line) => {
        try {
          const obj = JSON.parse(line);
          if (!obj || typeof obj !== 'object') return null;
          const textVal = obj[spec.jsonFields.text];
          const sidVal = obj[spec.jsonFields.sessionId];
          const levelVal = obj[spec.jsonFields.level];
          return {
            level: typeof levelVal === 'string' && levelVal ? levelVal : 'info',
            kind: typeof obj.type === 'string' ? obj.type : 'message',
            text: typeof textVal === 'string' ? textVal : JSON.stringify(obj).slice(0, 300),
            ...(typeof sidVal === 'string' && sidVal.trim() ? { sessionId: sidVal.trim() } : {}),
          };
        } catch {
          return null;
        }
      }
    : null;

  return new GenericCliProvider({
    id: spec.id,
    name: spec.name,
    command: spec.command,
    envBinKey: spec.envBinKey,
    versionArgs: spec.versionArgs,
    capabilities: spec.capabilities,
    buildArgs: (prompt, options = {}) => renderArgsTemplate(spec.argsTemplate, {
      prompt,
      model: options.model || '',
      effort: options.effort || '',
      mode: options.mode || options.permissionMode || '',
      sessionId: options.sessionId || '',
    }),
    parseLine,
  });
}

export function registerCustomProviders(registry, specs = []) {
  if (!Array.isArray(specs)) return [];
  const registered = [];
  for (const spec of specs) {
    try {
      // 走 registerCustom：内置 id 一律拒绝，避免自定义配置把 agy/dsh/claude/codex 覆盖掉。
      const provider = registry.registerCustom(spec);
      registered.push(provider.id);
    } catch (err) {
      console.warn(`[providers] 跳过非法自定义 provider ${spec?.id ?? '(unknown)'}: ${err?.message || err}`);
    }
  }
  return registered;
}
