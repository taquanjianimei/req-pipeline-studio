import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function isSafeReqDirName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(name);
}

export function isSafeTaskId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,32}$/.test(id);
}

export function resolveInside(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path traversal blocked');
  }
  return resolvedTarget;
}

export function isDirectorySync(target) {
  try {
    return fsSync.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function isSamePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === 'win32'
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

export async function readTextSafe(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function statSafe(file) {
  try {
    return await fs.stat(file);
  } catch {
    return null;
  }
}

export async function writeFileAtomic(target, content) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, content, 'utf8');
  try {
    await fs.rename(temp, target);
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EBUSY'].includes(err?.code)) {
      await fs.copyFile(temp, target);
      await fs.unlink(temp).catch(() => {});
    } else {
      await fs.unlink(temp).catch(() => {});
      throw err;
    }
  }
}

export async function writeJsonAtomic(target, value) {
  await writeFileAtomic(target, JSON.stringify(value, null, 2));
}
