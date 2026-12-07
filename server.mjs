import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HOST, PORT } from './src/config/constants.mjs';
import { isRegisteredWorkspace, loadConfig, removeRuntimePidFile, writeRuntimePidFile } from './src/config/store.mjs';
import {
  readReqConfig,
  resolveEffectiveTaskDsh,
  validateDshOptions,
  validateReqConfig,
  validateStageRouting,
  writeReqConfigAtomic,
} from './src/config/req-config.mjs';
import { sendJson } from './src/infra/http.mjs';
import { isSafeReqDirName, isSamePath, resolveInside } from './src/infra/fs-safe.mjs';
import { killProcessTree } from './src/infra/process.mjs';
import { getGitBranchLight } from './src/workspace/git.mjs';
import {
  checkPrdGateNative,
  scanRequirementsNative,
  scanSingleRequirementNative,
} from './src/workspace/requirements.mjs';
import { BaseAgentProvider, normalizeAgentEvent, normalizeAgentResult } from './src/providers/contract.mjs';
import {
  AgyProvider,
  buildAgyArgs,
  parseAgyStreamLine,
  resolveAgyExecutable,
  spawnAgyProcess,
  validateAgyOptions,
} from './src/providers/agy.mjs';
import { DshProvider, normalizeDshTimeouts } from './src/providers/dsh.mjs';
import { ClaudeCodeProvider, buildClaudeArgs, parseClaudeStreamLine } from './src/providers/claude.mjs';
import { CodexProvider, buildCodexArgs, parseCodexStreamLine } from './src/providers/codex.mjs';
import { GenericCliProvider } from './src/providers/generic-cli.mjs';
import { createCustomCliProvider, registerCustomProviders, validateCustomProviderSpec } from './src/providers/custom.mjs';
import {
  ProviderRegistry,
  createDefaultProviderRegistry,
  defaultProviderRegistry,
} from './src/providers/registry.mjs';
import { createRuntimeContext, defaultRuntime } from './src/orchestrator/runtime.mjs';
import { finalizePipeline } from './src/orchestrator/state.mjs';
import { processResumeCheckpointOnStartup } from './src/self-heal/checkpoint.mjs';
import { handleApi } from './src/routes/index.mjs';
import { handleStatic } from './src/routes/static.mjs';

const __filename = fileURLToPath(import.meta.url);
const { activeJobs, activePipelines, restartingPorts } = defaultRuntime;

export function createAppServer(options = {}) {
  const onShutdown = typeof options.onShutdown === 'function' ? options.onShutdown : null;
  const restartService = typeof options.restartService === 'function' ? options.restartService : null;
  const resumeDir = typeof options.resumeDir === 'string' && options.resumeDir.trim() ? options.resumeDir.trim() : '';
  const registry = options.registry || defaultProviderRegistry;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url, {
          onShutdown,
          getPort: () => server.address()?.port || PORT,
          getResumeContext: () => ({ restartService, resumeDir }),
          registry,
        });
      } else {
        await handleStatic(res, url);
      }
    } catch (err) {
      const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, statusCode, { ok: false, error: err?.message || String(err) });
    }
  });

  // 供单测/外部显式触发启动认领（正常启动路径由 listen 回调自动执行）。
  server.processResumeCheckpointOnStartup = (opts = {}) => processResumeCheckpointOnStartup({
    port: opts.port ?? (server.address()?.port || PORT),
    resumeDir: opts.resumeDir ?? resumeDir,
    restartService: opts.restartService ?? restartService ?? undefined,
  });
  return server;
}

let shutdownPromise = null;

function performGracefulShutdown(signal, { server = null, port = PORT, exit = false } = {}) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    console.log(`[Req Pipeline Studio] received ${signal}, cancelling active pipelines...`);
    try {
      for (const run of activePipelines.values()) {
        if (run.finalizePromise) {
          await run.finalizePromise.catch(() => {});
          continue;
        }
        // 自愈重启态：保持 RESTARTING 落盘，严禁覆写为 CANCELLED（新进程会认领检查点续跑）。
        if (run.restarting === true || run.status === 'RESTARTING' || restartingPorts.has(port)) {
          await run.persistChain?.catch(() => {});
          continue;
        }
        if (run.status !== 'running' || run.finalized) {
          await run.persistChain?.catch(() => {});
          continue;
        }
        run.cancelRequested = true;
        const child = run.activeChild;
        run.activeChild = null;
        if (run.activeChildren instanceof Map) {
          for (const item of run.activeChildren.values()) {
            if (item?.job) {
              item.job.killRequested = true;
              if (item.job.child?.pid) try { await killProcessTree(item.job.child.pid); } catch {}
            }
          }
          run.activeChildren.clear();
        }
        if (child?.handle) {
          try { await child.handle.kill(); } catch { /* already exited */ }
        }
        if (child?.job) {
          child.job.killRequested = true;
          if (child.job.child?.pid) {
            try { await killProcessTree(child.job.child.pid); } catch { /* already exited */ }
          }
        }
        await finalizePipeline(run, 'CANCELLED', { text: `服务收到 ${signal}，流水线已中止` });
      }

      for (const job of activeJobs.values()) {
        if (job.status !== 'running') continue;
        job.killRequested = true;
        job.status = 'killed';
        if (job.child?.pid) {
          try { await killProcessTree(job.child.pid); } catch { /* already exited */ }
        }
      }

      if (server) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          timer.unref?.();
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      await removeRuntimePidFile(port);
    } catch (err) {
      console.error(`[Req Pipeline Studio] 关停流程异常：${err?.message || err}`);
    } finally {
      if (exit) process.exit(0);
    }
  })();
  return shutdownPromise;
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? entry.toLowerCase() === __filename.toLowerCase()
    : entry === __filename;
})();

if (isMainModule) {
  // 启动时自动加载 .panel-config.json 中声明的 customProviders
  loadConfig()
    .then((cfg) => {
      if (Array.isArray(cfg?.customProviders) && cfg.customProviders.length > 0) {
        registerCustomProviders(defaultProviderRegistry, cfg.customProviders);
      }
    })
    .catch(() => {});

  const server = createAppServer({
    onShutdown: (signal) => performGracefulShutdown(signal, { server, port: PORT, exit: true }),
  });
  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`[Req Pipeline Studio] 端口 ${PORT} 已被占用，请先停止占用进程或通过 -Port 指定其他端口。`);
    } else {
      console.error(`[Req Pipeline Studio] 服务启动失败：${err?.message || String(err)}`);
    }
    process.exit(1);
  });
  server.listen(PORT, HOST, async () => {
    await writeRuntimePidFile(PORT);
    console.log(`[Req Pipeline Studio] running at http://${HOST}:${PORT}`);
    await processResumeCheckpointOnStartup({ port: PORT }).catch((err) => {
      console.warn(`[Req Pipeline Studio] 自愈恢复检查点处理失败：${err?.message || err}`);
    });
  });
  process.once('SIGINT', () => { void performGracefulShutdown('SIGINT', { server, port: PORT, exit: true }); });
  process.once('SIGTERM', () => { void performGracefulShutdown('SIGTERM', { server, port: PORT, exit: true }); });
}

export {
  isSafeReqDirName,
  resolveInside,
  scanRequirementsNative,
  scanSingleRequirementNative,
  checkPrdGateNative,
  getGitBranchLight,
  isSamePath,
  isRegisteredWorkspace,
  resolveAgyExecutable,
  validateAgyOptions,
  validateReqConfig,
  validateDshOptions,
  resolveEffectiveTaskDsh,
  normalizeDshTimeouts,
  readReqConfig,
  writeReqConfigAtomic,
  buildAgyArgs,
  parseAgyStreamLine,
  spawnAgyProcess,
  killProcessTree,
  processResumeCheckpointOnStartup,
  performGracefulShutdown,
  validateStageRouting,
  BaseAgentProvider,
  ProviderRegistry,
  createDefaultProviderRegistry,
  defaultProviderRegistry,
  AgyProvider,
  DshProvider,
  ClaudeCodeProvider,
  buildClaudeArgs,
  parseClaudeStreamLine,
  CodexProvider,
  buildCodexArgs,
  parseCodexStreamLine,
  GenericCliProvider,
  createCustomCliProvider,
  registerCustomProviders,
  validateCustomProviderSpec,
  createRuntimeContext,
  defaultRuntime,
  normalizeAgentEvent,
  normalizeAgentResult,
};
