import path from 'node:path';
import { createHttpError } from '../infra/http.mjs';
import { readTextSafe } from '../infra/fs-safe.mjs';

function normalizeRepoPath(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^["']+|["']+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('..')) return '';
  return cleaned;
}

function stripYamlQuotes(value) {
  return String(value ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function splitInlineList(raw) {
  const inner = String(raw ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  return inner ? inner.split(',').map((item) => stripYamlQuotes(item)).filter(Boolean) : [];
}

// 轻量 frontmatter 解析：只认顶层 key，其余行归入该 key 的 block，交由各自的解码器处理。
function parseFrontmatterFields(fmLines) {
  const fields = new Map();
  let currentKey = '';
  for (const rawLine of fmLines) {
    if (/^\s*#/.test(rawLine)) continue;
    const keyMatch = rawLine.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      fields.set(currentKey, { inline: keyMatch[2].trim(), block: [] });
      continue;
    }
    if (currentKey && rawLine.trim()) fields.get(currentKey)?.block.push(rawLine);
  }
  return fields;
}

function fieldList(field) {
  if (!field) return [];
  const items = [];
  if (field.inline && field.inline !== '[]') {
    if (field.inline.startsWith('[')) items.push(...splitInlineList(field.inline));
    else items.push(stripYamlQuotes(field.inline));
  }
  for (const line of field.block || []) {
    const item = line.match(/^\s*-\s*(.+?)\s*$/);
    if (item) items.push(stripYamlQuotes(item[1]));
  }
  return items.filter(Boolean);
}

// verify 是对象数组：支持 `- name: x` 起始项、同层 key 续写，以及 argv 的行内/换行两种写法。
function parseVerifyField(field, taskId) {
  if (!field) return [];
  const rawItems = [];
  let current = null;
  let itemIndent = -1;
  for (const line of field.block || []) {
    const dash = line.match(/^(\s*)-\s*(.*)$/);
    if (dash && (itemIndent < 0 || dash[1].length <= itemIndent)) {
      itemIndent = dash[1].length;
      current = { props: new Map(), argvBlock: [] };
      rawItems.push(current);
      const rest = dash[2].trim();
      const kv = rest.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (kv) current.props.set(kv[1], kv[2].trim());
      else current.props.set('name', stripYamlQuotes(rest));
      continue;
    }
    if (!current) continue;
    const nestedItem = line.match(/^\s*-\s*(.+?)\s*$/);
    if (nestedItem) {
      current.argvBlock.push(stripYamlQuotes(nestedItem[1]));
      continue;
    }
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (kv) current.props.set(kv[1], kv[2].trim());
  }

  return rawItems.map((raw) => {
    const name = stripYamlQuotes(raw.props.get('name') || '');
    if (!name) throw createHttpError(400, `任务 ${taskId} 的 verify 项缺少 name`);
    const argvRaw = raw.props.get('argv') || '';
    const argv = raw.argvBlock.length > 0
      ? raw.argvBlock
      : (argvRaw.startsWith('[') ? splitInlineList(argvRaw) : (stripYamlQuotes(argvRaw) ? [stripYamlQuotes(argvRaw)] : []));
    if (argv.length === 0) throw createHttpError(400, `任务 ${taskId} 的 verify(${name}) 缺少 argv`);
    for (const arg of argv) {
      if (typeof arg !== 'string' || arg.length === 0 || /[\x00\r\n]/.test(arg)) {
        throw createHttpError(400, `任务 ${taskId} 的 verify(${name}) argv 必须是非空字符串且不含换行/NUL`);
      }
    }
    const expect = stripYamlQuotes(raw.props.get('expect') || '') || 'exit0';
    if (expect !== 'exit0') throw createHttpError(400, `任务 ${taskId} 的 verify(${name}) expect 仅支持 exit0`);
    const timeoutRaw = stripYamlQuotes(raw.props.get('timeout_seconds') ?? raw.props.get('timeoutSeconds') ?? '');
    const timeoutSeconds = timeoutRaw === '' ? 300 : Number(timeoutRaw);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 1800) {
      throw createHttpError(400, `任务 ${taskId} 的 verify(${name}) timeout_seconds 必须是 5..1800 的整数`);
    }
    const optional = ['true', 'yes', '1'].includes(stripYamlQuotes(raw.props.get('optional') || '').toLowerCase());
    return { name, argv, expect, timeoutSeconds, optional };
  });
}

// glob 转成可视作写冲突边界的路径前缀：`src/providers/*.mjs` → `src/providers`；
// 纯通配（`*`）退化为 `*`，等价于未声明边界，冲突判定保守串行。
function globToScopePrefix(glob) {
  const segments = glob.split('/');
  const starIndex = segments.findIndex((segment) => segment.includes('*'));
  if (starIndex === 0) return '*';
  if (starIndex > 0) return segments.slice(0, starIndex).join('/');
  return glob;
}
/**
 * 解析任务书（Txx.md）的契约：
 * - YAML frontmatter：id / title / depends_on / allowed_globs / verify / ac（兼容 camelCase 别名）
 * - 未声明 allowed_globs 时降级解析正文「允许修改的文件」章节，并标记 legacyContract
 * - 声明未知 depends_on 或非法 verify 时直接抛 400
 */
export function parseTaskSpecMetadata(taskId, markdownText, validTaskIds = null) {
  const text = String(markdownText || '');
  const allowedFiles = [];

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields = fmMatch ? parseFrontmatterFields(fmMatch[1].split(/\r?\n/)) : new Map();
  const dependsOn = fieldList(fields.get('depends_on') || fields.get('dependsOn'))
    .filter((dep) => dep !== taskId);
  const allowedGlobs = [...new Set(
    fieldList(fields.get('allowed_globs') || fields.get('allowedGlobs'))
      .map((glob) => normalizeRepoPath(glob))
      .filter(Boolean),
  )];

  // 解析「允许修改的文件」/「Allowed Files」章节
  const body = fmMatch ? text.slice(fmMatch[0].length) : text;
  const lines = body.split(/\r?\n/);
  let inAllowedSection = false;
  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (heading) {
      const title = heading[1];
      if (/允许修改的文件|允许改动的文件|修改范围|Allowed\s+Files/i.test(title)) {
        inAllowedSection = true;
      } else if (inAllowedSection) {
        break;
      }
      continue;
    }
    if (!inAllowedSection) continue;
    const trimmed = line.trim();
    if (!trimmed || /^<!--/.test(trimmed)) continue;

    // 优先提取反引号中的路径
    const backtickMatches = [...trimmed.matchAll(/`([^`]+)`/g)];
    if (backtickMatches.length > 0) {
      for (const m of backtickMatches) {
        const p = normalizeRepoPath(m[1]);
        if (p && (p.includes('/') || /\.[A-Za-z0-9]+$/.test(p))) {
          allowedFiles.push(p);
        }
      }
      continue;
    }

    // 其次提取纯列表项：- src/foo.mjs（可选括号说明）
    const bullet = trimmed.match(/^[-*+]\s+([^\s（(]+)/);
    if (bullet) {
      const p = normalizeRepoPath(bullet[1]);
      if (p && (p.includes('/') || /\.[A-Za-z0-9]+$/.test(p))) {
        allowedFiles.push(p);
      }
    }
  }

  const validSet = validTaskIds ? new Set(validTaskIds) : null;
  if (validSet) {
    const unknown = [...new Set(dependsOn.filter((dep) => !validSet.has(dep)))];
    if (unknown.length > 0) {
      throw createHttpError(400, `任务 ${taskId} 的 depends_on 声明了未知任务：${unknown.join(', ')}`);
    }
  }
  const uniqueFiles = allowedGlobs.length > 0
    ? [...new Set(allowedGlobs.map(globToScopePrefix))]
    : [...new Set(allowedFiles)];

  return {
    taskId,
    id: stripYamlQuotes(fields.get('id')?.inline || '') || taskId,
    title: stripYamlQuotes(fields.get('title')?.inline || ''),
    dependsOn: [...new Set(dependsOn)],
    allowedFiles: uniqueFiles,
    allowedGlobs,
    hasExplicitScope: uniqueFiles.length > 0,
    legacyContract: allowedGlobs.length === 0,
    verify: parseVerifyField(fields.get('verify'), taskId),
    ac: fieldList(fields.get('ac')),
  };
}

function pathMatchesOrOverlaps(a, b) {
  if (a === b) return true;
  const cleanA = a.replace(/\/\*+$/, '');
  const cleanB = b.replace(/\/\*+$/, '');
  if (!cleanA || !cleanB || cleanA === '*' || cleanB === '*') return true;
  if (cleanA === cleanB) return true;
  if (cleanB.startsWith(`${cleanA}/`) || cleanA.startsWith(`${cleanB}/`)) return true;
  return false;
}

/**
 * 判断两个任务的文件边界是否存在潜在写冲突。
 * 安全兜底：只要任一任务未显式声明允许修改的文件，一律视为冲突（退回串行）。
 */
export function scopesOverlap(specA, specB) {
  if (!specA?.hasExplicitScope || !specB?.hasExplicitScope) return true;
  for (const fileA of specA.allowedFiles) {
    for (const fileB of specB.allowedFiles) {
      if (pathMatchesOrOverlaps(fileA, fileB)) return true;
    }
  }
  return false;
}

/**
 * 基于 Kahn 拓扑排序 + 文件冲突贪心分波，生成无冲突并发执行计划。
 */
export function buildTaskExecutionWaves(taskSpecs, { maxConcurrency = 1 } = {}) {
  const limit = Math.max(1, Math.min(4, Number.isInteger(maxConcurrency) ? maxConcurrency : 1));
  const specs = Array.isArray(taskSpecs) ? taskSpecs : [];
  const byId = new Map(specs.map((s) => [s.taskId, s]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const spec of specs) {
    const validDeps = (spec.dependsOn || []).filter((d) => byId.has(d) && d !== spec.taskId);
    inDegree.set(spec.taskId, validDeps.length);
    if (!dependents.has(spec.taskId)) dependents.set(spec.taskId, []);
    for (const dep of validDeps) {
      if (!dependents.has(dep)) dependents.set(dep, []);
      dependents.get(dep).push(spec.taskId);
    }
  }

  const remaining = new Set(specs.map((s) => s.taskId));
  const waves = [];

  while (remaining.size > 0) {
    const ready = [...remaining].filter((id) => (inDegree.get(id) || 0) === 0);
    if (ready.length === 0) {
      const cycleNodes = [...remaining].join(' -> ');
      throw createHttpError(400, `任务依赖存在环路，无法调度：${cycleNodes}`);
    }

    const wave = [];
    for (const candidateId of ready) {
      if (wave.length >= limit) break;
      const candidateSpec = byId.get(candidateId);
      if (wave.length === 0) {
        wave.push(candidateId);
        continue;
      }
      const hasConflict = wave.some((chosenId) => scopesOverlap(byId.get(chosenId), candidateSpec));
      if (!hasConflict) {
        wave.push(candidateId);
      }
    }

    waves.push(wave);
    for (const doneId of wave) {
      remaining.delete(doneId);
      for (const nextId of dependents.get(doneId) || []) {
        inDegree.set(nextId, (inDegree.get(nextId) || 1) - 1);
      }
    }
  }

  return {
    maxConcurrency: limit,
    waves,
    nodes: Object.fromEntries(specs.map((s) => [s.taskId, s])),
  };
}

export async function loadTaskDagPlan(reqRoot, taskIds, { maxConcurrency = 1 } = {}) {
  const specs = await Promise.all(
    taskIds.map(async (taskId) => {
      const md = await readTextSafe(path.join(reqRoot, 'tasks', `${taskId}.md`));
      return parseTaskSpecMetadata(taskId, md || '', taskIds);
    }),
  );
  return buildTaskExecutionWaves(specs, { maxConcurrency });
}

export function formatDagPlanSummary(plan) {
  const parts = plan.waves.map((w, idx) => `W${idx + 1}[${w.join(' || ')}]`);
  return `DAG 调度计划（最大并发 ${plan.maxConcurrency}）：${parts.join(' → ')}`;
}
