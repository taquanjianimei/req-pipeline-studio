import fsSync from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig } from '../config/store.mjs';
import { readJsonBody, sendJson } from '../infra/http.mjs';

export async function handleWorkspaceRoutes(req, res, url) {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/api/workspaces') {
    const cfg = await loadConfig();
    const list = cfg.workspaces.map((p) => ({ path: p, exists: fsSync.existsSync(p) }));
    return sendJson(res, 200, { ok: true, workspaces: list, activeWorkspace: cfg.activeWorkspace });
  }

  if (req.method === 'POST' && pathname === '/api/workspaces') {
    const body = await readJsonBody(req);
    const target = typeof body.path === 'string' ? body.path.trim() : '';
    if (!target || !fsSync.existsSync(target) || !fsSync.statSync(target).isDirectory()) {
      return sendJson(res, 400, { ok: false, error: '目录不存在或不是有效文件夹' });
    }
    const resolved = path.resolve(target);
    const cfg = await loadConfig();
    if (!cfg.workspaces.some((w) => w.toLowerCase() === resolved.toLowerCase())) {
      cfg.workspaces.unshift(resolved);
    }
    cfg.activeWorkspace = resolved;
    await saveConfig(cfg);
    return sendJson(res, 200, { ok: true, workspaces: cfg.workspaces.map((p) => ({ path: p, exists: fsSync.existsSync(p) })), activeWorkspace: resolved });
  }

  if (req.method === 'DELETE' && pathname === '/api/workspaces') {
    const target = url.searchParams.get('path') || '';
    const cfg = await loadConfig();
    cfg.workspaces = cfg.workspaces.filter((w) => w.toLowerCase() !== target.toLowerCase());
    if (cfg.activeWorkspace?.toLowerCase() === target.toLowerCase()) {
      cfg.activeWorkspace = cfg.workspaces[0] || __dirname;
    }
    await saveConfig(cfg);
    return sendJson(res, 200, { ok: true, workspaces: cfg.workspaces.map((p) => ({ path: p, exists: fsSync.existsSync(p) })), activeWorkspace: cfg.activeWorkspace });
  }


  return false;
}
