import { PORT } from '../config/constants.mjs';
import { assertLocalWriteRequest, sendJson } from '../infra/http.mjs';
import { defaultProviderRegistry } from '../providers/registry.mjs';
import { handleSystemRoutes } from './system.mjs';
import { handleProviderRoutes } from './providers.mjs';
import { handleWorkspaceRoutes } from './workspaces.mjs';
import { handleReqRoutes } from './reqs.mjs';
import { handlePipelineRoutes } from './pipeline.mjs';
import { handleJobRoutes } from './jobs.mjs';

export async function handleApi(
  req,
  res,
  url,
  { onShutdown = null, getPort = () => PORT, getResumeContext = () => ({}), registry = defaultProviderRegistry } = {},
) {
  const { pathname } = url;
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
    try {
      assertLocalWriteRequest(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 403, { ok: false, error: err.message });
    }
  }
  if (pathname.startsWith('/api/pipeline/')) {
    try {
      assertLocalWriteRequest(req);
    } catch (err) {
      return sendJson(res, err.statusCode || 403, { ok: false, error: err.message });
    }
  }

  if ((await handleSystemRoutes(req, res, url, { onShutdown, getPort })) !== false) return;
  if ((await handleProviderRoutes(req, res, url, { registry })) !== false) return;
  if ((await handleWorkspaceRoutes(req, res, url)) !== false) return;
  if ((await handleReqRoutes(req, res, url)) !== false) return;
  if ((await handlePipelineRoutes(req, res, url, { getPort, getResumeContext })) !== false) return;
  if ((await handleJobRoutes(req, res, url, { getPort, getResumeContext })) !== false) return;
  sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${req.method} ${url.pathname}` });
}
