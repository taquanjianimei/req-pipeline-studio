import fs from 'node:fs/promises';
import path from 'node:path';
import { MIME_TYPES, PUBLIC_DIR } from '../config/constants.mjs';
import { resolveInside } from '../infra/fs-safe.mjs';

export async function handleStatic(res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  let target;
  try {
    target = resolveInside(PUBLIC_DIR, rel);
  } catch {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await fs.readFile(target);
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}
