import { isSamePath } from '../infra/fs-safe.mjs';

/**
 * 集中式运行态容器（替代原先散落在 server.mjs 顶层的全局 Map/Set）
 *
 * 支持在 createAppServer() 或单元测试中独立实例化，避免多实例运行态串扰。
 */
export function createRuntimeContext() {
  const activeJobs = new Map();
  const activePipelines = new Map();
  const restartingPorts = new Set();
  const environmentHealthCache = { key: null, value: null, expiresAt: 0 };
  const environmentHealthInflight = new Map();

  function getActiveCount() {
    let count = 0;
    for (const run of activePipelines.values()) {
      if (run.status === 'running' && !run.finalized) count += 1;
    }
    for (const job of activeJobs.values()) {
      if (job.status === 'running') count += 1;
    }
    return count;
  }

  function getActivePipelineForWorkspace(workDir) {
    for (const run of activePipelines.values()) {
      if (run.status === 'running' && !run.finalized && isSamePath(run.workDir, workDir)) return run;
    }
    return null;
  }

  return {
    activeJobs,
    activePipelines,
    restartingPorts,
    environmentHealthCache,
    environmentHealthInflight,
    getActiveCount,
    getActivePipelineForWorkspace,
  };
}

export const defaultRuntime = createRuntimeContext();
