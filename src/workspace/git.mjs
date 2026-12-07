import path from 'node:path';
import { runProcess } from '../infra/process.mjs';
import { readTextSafe, statSafe } from '../infra/fs-safe.mjs';

export async function getGitSummary(workDir) {
  const inside = await runProcess('git', ['-C', workDir, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 5000 });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, branch: null, statusLines: [], diffStat: '' };
  }
  const [branchRes, statusRes, diffRes] = await Promise.all([
    runProcess('git', ['-C', workDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 5000 }),
    runProcess('git', ['-C', workDir, '-c', 'core.quotepath=false', 'status', '--short'], { timeoutMs: 5000 }),
    runProcess('git', ['-C', workDir, 'diff', '--ignore-cr-at-eol', '--stat'], { timeoutMs: 5000 }),
  ]);
  return {
    isGitRepo: true,
    branch: branchRes.stdout.trim() || 'HEAD',
    statusLines: statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0),
    diffStat: diffRes.stdout.trim(),
  };
}

export async function findGitMarker(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const marker = path.join(current, '.git');
    const st = await statSafe(marker);
    if (st) return { marker, isDirectory: st.isDirectory() };
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export async function getGitBranchLight(workDir) {
  const resolvedWorkDir = path.resolve(workDir);
  const marker = await findGitMarker(resolvedWorkDir);
  if (!marker) return { isGitRepo: false, branch: null };

  const pointer = marker.isDirectory ? null : await readTextSafe(marker.marker);
  const gitDirMatch = pointer ? pointer.match(/^gitdir:\s*(.+?)\s*$/m) : null;
  const gitDir = marker.isDirectory
    ? marker.marker
    : (gitDirMatch ? path.resolve(path.dirname(marker.marker), gitDirMatch[1]) : null);
  const head = gitDir ? await readTextSafe(path.join(gitDir, 'HEAD')) : null;
  if (head) {
    const value = head.trim();
    const ref = value.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (ref) return { isGitRepo: true, branch: ref[1].trim() };
    if (/^[0-9a-f]{7,40}$/i.test(value)) return { isGitRepo: true, branch: 'HEAD' };
  }

  const inside = await runProcess('git', ['-C', resolvedWorkDir, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 5000 });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, branch: null };
  }
  const branchRes = await runProcess('git', ['-C', resolvedWorkDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 5000 });
  return { isGitRepo: true, branch: branchRes.stdout.trim() || 'HEAD' };
}

export async function getGitDiffStatSafe(workDir) {
  if (!workDir) return null;
  const resolved = path.resolve(workDir);
  const probe = await runProcess('git', ['-C', resolved, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 5000 });
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') return null;
  const diff = await runProcess('git', ['-C', resolved, 'diff', '--ignore-cr-at-eol', '--stat'], { timeoutMs: 5000 });
  if (diff.code !== 0) return null;
  return diff.stdout.trim();
}

export function parseUnifiedDiff(diffText) {
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      currentFile = {
        file: m ? m[2] : line.slice(11).trim(),
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
      currentHunk = null;
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith('+++ b/')) {
      currentFile.file = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('index ') || line.startsWith('new file ') || line.startsWith('deleted file ')) {
      continue;
    }
    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      currentHunk = { header: line, lines: [] };
      currentFile.hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith('+')) {
      currentFile.additions += 1;
      currentHunk.lines.push({ type: 'add', oldLine: null, newLine, content: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith('-')) {
      currentFile.deletions += 1;
      currentHunk.lines.push({ type: 'del', oldLine, newLine: null, content: line.slice(1) });
      oldLine += 1;
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ type: 'ctx', oldLine, newLine, content: line.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }
  return files;
}

export async function getGitUnifiedDiff(workDir, { maxBytes = 250_000 } = {}) {
  if (!workDir) return { isGitRepo: false, truncated: false, files: [] };
  const resolved = path.resolve(workDir);
  const probe = await runProcess('git', ['-C', resolved, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 5000 });
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    return { isGitRepo: false, truncated: false, files: [] };
  }
  const res = await runProcess('git', ['-C', resolved, '-c', 'core.quotepath=false', 'diff', '--ignore-cr-at-eol', '--unified=3', '--no-color'], { timeoutMs: 8000 });
  if (res.code !== 0) {
    return { isGitRepo: true, truncated: false, files: [] };
  }
  let raw = res.stdout || '';
  let truncated = false;
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    raw = raw.slice(0, maxBytes);
    truncated = true;
  }
  return {
    isGitRepo: true,
    truncated,
    files: parseUnifiedDiff(raw),
  };
}
