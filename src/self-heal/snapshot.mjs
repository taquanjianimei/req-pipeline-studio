import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveInside, writeJsonAtomic } from '../infra/fs-safe.mjs';
import { runProcess } from '../infra/process.mjs';

// 快照上限：既避免大仓库把磁盘写满，也保证自愈不被备份拖慢；超限只标记 truncated，不阻塞。
const MAX_BACKUP_FILES = 200;
const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024;

async function runGit(workDir, args, timeoutMs = 30_000) {
  const proc = await runProcess('git', args, { cwd: workDir, timeoutMs }).catch(() => null);
  return proc && proc.code === 0 ? proc.stdout : null;
}

function parsePorcelainZ(stdout) {
  const entries = [];
  const parts = String(stdout || '').split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    entries.push({ status, path: token.slice(3) });
    // -z 下重命名/复制条目后跟着一条原路径，需跳过。
    if (status.startsWith('R') || status.startsWith('C')) i += 1;
  }
  return entries;
}

// 非 git 目录返回 isGitRepo=false 的空基线，回滚时按“无基线”处理。
async function readWorkspaceChanges(workDir) {
  const stdout = await runGit(workDir, ['status', '--porcelain', '-z']);
  if (stdout === null) return { isGitRepo: false, dirty: [], untracked: [] };
  const entries = parsePorcelainZ(stdout);
  return {
    isGitRepo: true,
    dirty: entries.filter((entry) => entry.status !== '??'),
    untracked: entries.filter((entry) => entry.status === '??'),
  };
}

function snapshotRoot(runsDir, snapshotId) {
  return path.join(runsDir, 'snapshots', snapshotId);
}

export async function captureWorkspaceSnapshot({ workDir, runsDir, snapshotId }) {
  const root = snapshotRoot(runsDir, snapshotId);
  const changes = await readWorkspaceChanges(workDir);
  const preExistingDirty = changes.dirty.map((entry) => entry.path);
  const preExistingUntracked = changes.untracked.map((entry) => entry.path);
  const backedUpFiles = [];
  let truncated = false;

  if (changes.isGitRepo) {
    let count = 0;
    for (const rel of preExistingDirty) {
      const abs = path.join(workDir, rel);
      let stat = null;
      try {
        stat = await fs.stat(abs);
      } catch {
        continue; // 已删除的 tracked 文件没有内容可备份
      }
      if (!stat.isFile()) continue;
      if (count >= MAX_BACKUP_FILES || stat.size > MAX_BACKUP_FILE_BYTES) {
        truncated = true;
        if (count >= MAX_BACKUP_FILES) break;
        continue;
      }
      const target = resolveInside(path.join(root, 'files'), rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(abs, target);
      backedUpFiles.push(rel);
      count += 1;
    }
  }

  const manifest = {
    version: 1,
    snapshotId,
    createdAt: new Date().toISOString(),
    isGitRepo: changes.isGitRepo,
    truncated,
    preExistingDirty,
    preExistingUntracked,
    backedUpFiles,
  };
  await writeJsonAtomic(path.join(root, 'manifest.json'), manifest);
  return manifest;
}

export async function rollbackWorkspaceSnapshot({ workDir, runsDir, snapshotId }) {
  const root = snapshotRoot(runsDir, snapshotId);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  const changes = await readWorkspaceChanges(workDir);
  const preDirty = new Set(manifest.preExistingDirty || []);
  const preUntracked = new Set(manifest.preExistingUntracked || []);
  const backedUp = new Set(manifest.backedUpFiles || []);
  const removed = [];
  const restored = [];
  const checkedOut = [];
  const skipped = [];

  if (!changes.isGitRepo) {
    return { snapshotId, isGitRepo: false, removed, restored, checkedOut, skipped };
  }

  // 1) 修复期间新建的 untracked 文件：保留快照前已有项与 .workflow/reqs/ 下的流水线产物。
  for (const rel of changes.untracked.map((entry) => entry.path)) {
    if (preUntracked.has(rel)) continue;
    if (rel === '.workflow' || rel.startsWith('.workflow/') || rel.startsWith('.workflow\\')) continue;
    try {
      await fs.rm(path.join(workDir, rel), { force: true });
      removed.push(rel);
    } catch {
      skipped.push(rel);
    }
  }

  // 2) 快照前已脏且已备份的文件：从快照恢复原内容。
  for (const rel of backedUp) {
    const source = resolveInside(path.join(root, 'files'), rel);
    const dest = path.join(workDir, rel);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(source, dest);
      restored.push(rel);
    } catch {
      skipped.push(rel);
    }
  }

  // 3) 快照前干净、修复后被改脏（含已 git add）的 tracked 文件：从 HEAD 还原。
  // 快照前已脏但未备份的文件（truncated）不做处理，避免丢失用户原有改动。
  for (const rel of changes.dirty.map((entry) => entry.path)) {
    if (preDirty.has(rel) || backedUp.has(rel)) continue;
    const ok = await runGit(workDir, ['checkout', 'HEAD', '--', rel]);
    if (ok !== null) checkedOut.push(rel);
    else skipped.push(rel);
  }

  return { snapshotId, isGitRepo: true, removed, restored, checkedOut, skipped };
}

export async function listWorkspaceSnapshots({ runsDir }) {
  const base = path.join(runsDir, 'snapshots');
  const names = await fs.readdir(base).catch(() => []);
  const snapshots = [];
  for (const name of names) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(base, name, 'manifest.json'), 'utf8'));
      snapshots.push({
        snapshotId: manifest.snapshotId || name,
        createdAt: manifest.createdAt,
        isGitRepo: manifest.isGitRepo !== false,
        truncated: Boolean(manifest.truncated),
        preExistingDirty: (manifest.preExistingDirty || []).length,
        preExistingUntracked: (manifest.preExistingUntracked || []).length,
        backedUpFiles: (manifest.backedUpFiles || []).length,
      });
    } catch {
      // 损坏或不完整的快照目录直接忽略。
    }
  }
  return snapshots.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}
