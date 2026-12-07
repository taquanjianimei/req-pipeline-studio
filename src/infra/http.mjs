import { LOCAL_HOSTNAMES } from '../config/constants.mjs';

export function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 5 * 1024 * 1024) {
      throw new Error('Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function parseHostHeader(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /[\s/\\?#@]/.test(raw)) return null;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port };
  } catch {
    return null;
  }
}

export function assertLocalWriteRequest(req) {
  const host = parseHostHeader(req.headers.host);
  if (!host || !LOCAL_HOSTNAMES.has(host.hostname)) {
    throw createHttpError(403, 'Forbidden: untrusted Host header');
  }

  const originHeader = req.headers.origin;
  if (originHeader === undefined) return;
  if (typeof originHeader !== 'string' || !originHeader.trim() || /\s/.test(originHeader.trim())) {
    throw createHttpError(403, 'Forbidden: invalid Origin header');
  }

  let origin;
  try {
    origin = new URL(originHeader.trim());
  } catch {
    throw createHttpError(403, 'Forbidden: invalid Origin header');
  }
  if (origin.protocol !== 'http:' || origin.username || origin.password) {
    throw createHttpError(403, 'Forbidden: untrusted Origin header');
  }
  if (origin.pathname !== '/' || origin.search || origin.hash) {
    throw createHttpError(403, 'Forbidden: untrusted Origin header');
  }
  if (!LOCAL_HOSTNAMES.has(origin.hostname.toLowerCase())) {
    throw createHttpError(403, 'Forbidden: untrusted Origin header');
  }

  const localPort = req.socket?.localPort ? String(req.socket.localPort) : '';
  const allowedPorts = new Set([host.port, localPort].filter(Boolean));
  if (!origin.port || !allowedPorts.has(origin.port)) {
    throw createHttpError(403, 'Forbidden: Origin port mismatch');
  }
}
