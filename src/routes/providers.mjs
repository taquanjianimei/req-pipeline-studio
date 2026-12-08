import { loadConfig, saveConfig } from '../config/store.mjs';
import { validateCustomProviderSpec } from '../providers/custom.mjs';
import { assertLocalWriteRequest, readJsonBody, sendJson } from '../infra/http.mjs';
import {
  fetchRemoteModelIds,
  invalidateDshModelsCache,
  probeDshChannelsHealth,
  resolveDshChannelsConfigSync,
  validateDshChannelUpdate,
} from '../providers/dsh.mjs';
import { defaultRuntime } from '../orchestrator/runtime.mjs';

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

  if (req.method === 'GET' && pathname === '/api/dsh/channels') {
    const channels = await probeDshChannelsHealth();
    return sendJson(res, 200, { ok: true, channels });
  }

  if (req.method === 'PUT' && pathname === '/api/dsh/channels') {
    assertLocalWriteRequest(req);
    const body = await readJsonBody(req);
    const spec = validateDshChannelUpdate(body);
    const cfg = await loadConfig();
    const current = (cfg.dshChannels && typeof cfg.dshChannels === 'object' && !Array.isArray(cfg.dshChannels))
      ? { ...cfg.dshChannels }
      : {};
    const prev = (current[spec.channel] && typeof current[spec.channel] === 'object') ? { ...current[spec.channel] } : {};
    const nextEntry = { ...prev };
    if (spec.displayName !== undefined) nextEntry.displayName = spec.displayName;
    if (spec.protocol !== undefined) nextEntry.protocol = spec.protocol;
    if (spec.baseURL !== undefined) nextEntry.baseURL = spec.baseURL;
    if (spec.apiKeyEnv !== undefined) nextEntry.apiKeyEnv = spec.apiKeyEnv;
    if (spec.clearApiKey) delete nextEntry.apiKey;
    else if (spec.apiKey) nextEntry.apiKey = spec.apiKey;
    if (spec.models !== undefined) nextEntry.models = spec.models;
    current[spec.channel] = nextEntry;
    cfg.dshChannels = current;
    await saveConfig(cfg);
    invalidateDshModelsCache();
    defaultRuntime.environmentHealthCache.expiresAt = 0;
    const channels = await probeDshChannelsHealth();
    return sendJson(res, 200, { ok: true, channel: spec.channel, channels });
  }

  if (req.method === 'POST' && pathname === '/api/dsh/channels/probe-models') {
    assertLocalWriteRequest(req);
    const body = await readJsonBody(req);
    const channelName = typeof body.channel === 'string' ? body.channel.trim() : '';
    const resolved = channelName ? resolveDshChannelsConfigSync()[channelName] : null;
    const baseURL = typeof body.baseURL === 'string' && body.baseURL.trim()
      ? body.baseURL.trim()
      : (resolved?.baseURL || '');
    const apiKeyEnv = typeof body.apiKeyEnv === 'string' && body.apiKeyEnv.trim()
      ? body.apiKeyEnv.trim()
      : (resolved?.apiKeyEnv || '');
    const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim()
      ? body.apiKey.trim()
      : (resolved?.apiKey || '');
    const protocol = typeof body.protocol === 'string' && body.protocol.trim()
      ? body.protocol.trim()
      : (resolved?.protocol || 'openai-chat');
    const { ids, error } = await fetchRemoteModelIds({ baseURL, apiKeyEnv, apiKey, protocol });
    return sendJson(res, 200, { ok: true, models: ids, error });
  }

  if (req.method === 'DELETE' && pathname === '/api/dsh/channels') {
    assertLocalWriteRequest(req);
    const body = await readJsonBody(req);
    const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
    if (!channel) return sendJson(res, 400, { ok: false, error: 'channel 不能为空' });
    const cfg = await loadConfig();
    if (cfg.dshChannels && typeof cfg.dshChannels === 'object') {
      delete cfg.dshChannels[channel];
      await saveConfig(cfg);
    }
    invalidateDshModelsCache();
    defaultRuntime.environmentHealthCache.expiresAt = 0;
    const channels = await probeDshChannelsHealth();
    return sendJson(res, 200, { ok: true, channel, channels });
  }

  return false;
}
