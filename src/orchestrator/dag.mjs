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

/**
 * 解析任务书（Txx.md）的依赖声明与允许修改文件边界：
 * - YAML frontmatter 支持：
 *     depends_on: [T01, T02]
 *   或：
 *     depends_on:
 *       - T01
 *       - T02
 * - 正文「允许修改的文件」章节提取反引号路径或列表项路径。
 */
export function parseTaskSpecMetadata(taskId, markdownText, validTaskIds = null) {
  const text = String(markdownText || '');
  const dependsOn = [];
  const allowedFiles = [];

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    let inDependsList = false;
    for (const line of fmLines) {
      const inlineMatch = line.match(/^\s*depends_on\s*:\s*\[([^\]]*)\]\s*$/i);
      if (inlineMatch) {
        inDependsList = false;
        for (const item of inlineMatch[1].split(',')) {
          const dep = item.trim().replace(/^["']|["']$/g, '');
          if (dep && dep !== taskId) dependsOn.push(dep);
        }
        continue;
      }
      const singleMatch = line.match(/^\s*depends_on\s*:\s*([A-Za-z0-9_-]+)\s*$/i);
      if (singleMatch) {
        inDependsList = false;
        const dep = singleMatch[1].trim();
        if (dep && dep !== taskId) dependsOn.push(dep);
        continue;
      }
      if (/^\s*depends_on\s*:\s*$/i.test(line)) {
        inDependsList = true;
        continue;
      }
      if (inDependsList) {
        const listItem = line.match(/^\s*-\s*["']?([A-Za-z0-9_-]+)["']?\s*$/);
        if (listItem) {
          const dep = listItem[1].trim();
          if (dep && dep !== taskId) dependsOn.push(dep);
          continue;
        }
        if (line.trim() && !line.trim().startsWith('#')) {
          inDependsList = false;
        }
      }
    }
  }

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
  const uniqueDeps = [...new Set(dependsOn)].filter((d) => !validSet || validSet.has(d));
  const uniqueFiles = [...new Set(allowedFiles)];

  return {
    taskId,
    dependsOn: uniqueDeps,
    allowedFiles: uniqueFiles,
    hasExplicitScope: uniqueFiles.length > 0,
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
