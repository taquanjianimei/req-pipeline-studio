import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, DEFAULT_WORKSPACES, ROOT_DIR } from './constants.mjs';
import { isDirectorySync, isSamePath, writeJsonAtomic } from '../infra/fs-safe.mjs';

export async function loadConfig() {
  try {
    const raw = await fs.readFile(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.workspaces)) {
      return parsed;
    }
  } catch {
    // initialize default config
  }
  const existing = DEFAULT_WORKSPACES.filter((p) => fsSync.existsSync(p));
  const initial = {
    workspaces: existing.length > 0 ? existing : [ROOT_DIR],
    activeWorkspace: existing[0] || ROOT_DIR,
  };
  await saveConfig(initial);
  return initial;
}

export async function saveConfig(cfg) {
  // 原子写：并发写或崩溃时不会留下半截 JSON 把配置读挂。
  await writeJsonAtomic(CONFIG_FILE, cfg);
}

export function isRegisteredWorkspace(cfg, workDir) {
  if (!cfg || !Array.isArray(cfg.workspaces) || typeof workDir !== 'string' || !workDir.trim()) {
    return false;
  }
  const resolved = path.resolve(workDir);
  return isDirectorySync(resolved) && cfg.workspaces.some((workspace) => isSamePath(workspace, resolved));
}

export function runtimePidFilePath(port) {
  return path.join(ROOT_DIR, `.panel-runtime-${port}.json`);
}

export async function writeRuntimePidFile(port) {
  const file = runtimePidFilePath(port);
  try {
    await fs.writeFile(file, JSON.stringify({
      pid: process.pid,
      port,
      startedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error(`[Req Pipeline Studio] 运行期 PID 文件写入失败：${err?.message || err}`);
    return false;
  }
}

export async function removeRuntimePidFile(port) {
  const file = runtimePidFilePath(port);
  try {
    const meta = JSON.parse(await fs.readFile(file, 'utf8'));
    if (meta?.pid !== process.pid) return false;
    await fs.unlink(file);
    return true;
  } catch {
    return false;
  }
}
