import fs from 'node:fs/promises';
import { runProcess } from '../infra/process.mjs';

export function normalizeRelativePath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function escapeRegexChar(char) {
  return char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(pattern) {
  let out = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexChar(char);
    }
  }
  return new RegExp(`${out}$`);
}

export function matchGlob(filePath, pattern) {
  const target = normalizeRelativePath(filePath);
  if (!target) return false;
  let normalized = normalizeRelativePath(pattern);
  if (!normalized) return false;
  if (normalized.endsWith('/')) normalized += '**';
  if (!/[*?]/.test(normalized)) {
    // 无通配符时按目录前缀语义匹配：src/metrics 同时命中自身与 src/metrics 下的文件。
    return target === normalized || target.startsWith(`${normalized}/`);
  }
  return globToRegExp(normalized).test(target);
}

export function isPathIgnored(filePath, ignoreGlobs = []) {
  return ignoreGlobs.some((pattern) => matchGlob(filePath, pattern));
}

async function fingerprint(workDir, relPath) {
  try {
    const stat = await fs.stat(`${workDir}/${relPath}`);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'deleted';
  }
}

export async function captureChangedFiles(workDir) {
  const res = await runProcess('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: workDir,
    timeoutMs: 30_000,
  });
  if (res.code !== 0) {
    return { ok: false, reason: (res.stderr || '').trim() || `git status exit ${res.code}`, files: new Map() };
  }
  const files = new Map();
  const parts = String(res.stdout || '').split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const relPath = normalizeRelativePath(token.slice(3));
    // -z 下重命名/复制条目后跟着一条原路径，需跳过。
    if (status.startsWith('R') || status.startsWith('C')) i += 1;
    if (!relPath) continue;
    files.set(relPath, { status: status.trim(), fingerprint: await fingerprint(workDir, relPath) });
  }
  return { ok: true, reason: '', files };
}

function diffTouchedFiles(before, after) {
  const touched = [];
  for (const [relPath, info] of after.files) {
    const previous = before?.files instanceof Map ? before.files.get(relPath) : undefined;
    if (!previous || previous.fingerprint !== info.fingerprint) touched.push(relPath);
  }
  return touched.sort();
}

export async function evaluateTaskScope({
  workDir,
  reqDir,
  allowedGlobs = [],
  beforeSnapshot = null,
  ignoreGlobs = [],
}) {
  const after = await captureChangedFiles(workDir);
  if (!after.ok) {
    return { checked: false, reason: after.reason, violations: [], touchedFiles: [] };
  }
  const reqPrefix = normalizeRelativePath(`.workflow/reqs/${reqDir}`);
  const touchedFiles = diffTouchedFiles(beforeSnapshot, after);
  const inScope = (filePath) => allowedGlobs.some((glob) => matchGlob(filePath, glob));
  const violations = touchedFiles
    .filter((filePath) => !filePath.startsWith(`${reqPrefix}/`))
    .filter((filePath) => filePath !== reqPrefix)
    .filter((filePath) => !isPathIgnored(filePath, ignoreGlobs))
    .filter((filePath) => !inScope(filePath));
  return { checked: true, reason: '', violations, touchedFiles };
}
