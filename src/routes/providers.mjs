import { loadConfig, saveConfig } from '../config/store.mjs';
import { validateCustomProviderSpec } from '../providers/custom.mjs';
import { assertLocalWriteRequest, readJsonBody, sendJson } from '../infra/http.mjs';

export async function handleProviderRoutes(req, res, url, { registry }) {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/providers') {
    const includeHealth = url.searchParams.get('health') === '1';
    const refresh = url.searchParams.get('refresh') === '1';
    const providers = registry.list();
    if (!includeHealth) {
      return sendJson(res, 200, { ok: true, providers });
    }
    const health = await registry.healthAll({ refresh });
    return sendJson(res, 200, {
      ok: true,
      providers: providers.map((p) => ({ ...p, health: health[p.id] || null })),
    });
  }

  if (req.method === 'POST' && pathname === '/api/providers/custom') {
    assertLocalWriteRequest(req);
    const body = await readJsonBody(req);
    const spec = validateCustomProviderSpec(body);
    const provider = registry.registerCustom(spec);
    if (body.persist !== false) {
      const cfg = await loadConfig();
      const list = Array.isArray(cfg.customProviders) ? cfg.customProviders : [];
      const next = list.filter((item) => item?.id !== spec.id);
      next.push(spec);
      cfg.customProviders = next;
      await saveConfig(cfg);
    }
    return sendJson(res, 200, {
      ok: true,
      provider: { id: provider.id, name: provider.name, capabilities: { ...provider.capabilities } },
      providers: registry.list(),
    });
  }

  if (req.method === 'DELETE' && pathname === '/api/providers/custom') {
    assertLocalWriteRequest(req);
    const body = await readJsonBody(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'id 不能为空' });
    const removed = registry.unregister(id);
    const cfg = await loadConfig();
    if (Array.isArray(cfg.customProviders)) {
      cfg.customProviders = cfg.customProviders.filter((item) => item?.id !== id);
      await saveConfig(cfg);
    }
    return sendJson(res, 200, { ok: true, removed, providers: registry.list() });
  }

  return false;
}
