import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  captureWorkspaceSnapshot,
  listWorkspaceSnapshots,
  rollbackWorkspaceSnapshot,
} from '../src/self-heal/snapshot.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout;
}

test('自愈快照：回滚恢复修改、撤销新增、保留用户原有未跟踪文件与流水线产物', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'req-pipeline-snapshot-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const workDir = path.join(root, 'repo');
  const runsDir = path.join(root, 'runs');
  await fs.mkdir(workDir, { recursive: true });
  try {
    await git(workDir, 'init');
  } catch {
    t.skip('本机 git 不可用，跳过快照测试');
    return;
  }
  await git(workDir, 'config', 'user.email', 'test@example.com');
  await git(workDir, 'config', 'user.name', 'test');
  await fs.writeFile(path.join(workDir, 'tracked.txt'), 'v1\n', 'utf8');
  await git(workDir, 'add', 'tracked.txt');
  await git(workDir, 'commit', '-m', 'init');

  // 自愈开始前：已修改的 tracked + 用户自己的未跟踪文件
  await fs.writeFile(path.join(workDir, 'tracked.txt'), 'v1-dirty\n', 'utf8');
  await fs.writeFile(path.join(workDir, 'user-note.txt'), 'keep\n', 'utf8');

  const snapshot = await captureWorkspaceSnapshot({ workDir, runsDir, snapshotId: 'repair-1' });
  assert.equal(snapshot.isGitRepo, true);
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(snapshot.preExistingDirty, ['tracked.txt']);
  assert.deepEqual(snapshot.preExistingUntracked, ['user-note.txt']);
  assert.deepEqual(snapshot.backedUpFiles, ['tracked.txt']);

  // 自愈期间：继续改 tracked、新建文件、写流水线产物、改用户自己的未跟踪文件
  await fs.writeFile(path.join(workDir, 'tracked.txt'), 'v2-healed\n', 'utf8');
  await fs.writeFile(path.join(workDir, 'agent-new.txt'), 'junk\n', 'utf8');
  await fs.mkdir(path.join(workDir, '.workflow', 'reqs', 'REQ-1'), { recursive: true });
  await fs.writeFile(path.join(workDir, '.workflow', 'reqs', 'REQ-1', 'run.log'), 'log\n', 'utf8');
  await fs.writeFile(path.join(workDir, 'user-note.txt'), 'keep-edit\n', 'utf8');

  const result = await rollbackWorkspaceSnapshot({ workDir, runsDir, snapshotId: 'repair-1' });
  assert.deepEqual(result.restored, ['tracked.txt']);
  assert.equal(result.removed.includes('agent-new.txt'), true);
  assert.equal(result.removed.includes('.workflow/reqs/REQ-1/run.log'), false);
  assert.equal(await fs.readFile(path.join(workDir, 'tracked.txt'), 'utf8'), 'v1-dirty\n');
  assert.equal(await fs.readFile(path.join(workDir, 'user-note.txt'), 'utf8'), 'keep-edit\n');
  await assert.rejects(fs.access(path.join(workDir, 'agent-new.txt')));
  assert.equal(await fs.readFile(path.join(workDir, '.workflow', 'reqs', 'REQ-1', 'run.log'), 'utf8'), 'log\n');

  const listed = await listWorkspaceSnapshots({ runsDir });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].snapshotId, 'repair-1');
  assert.equal(listed[0].preExistingDirty, 1);
  assert.equal(listed[0].preExistingUntracked, 1);

  // 非 git 工作区：捕获/回滚都不应失败，回滚是 no-op
  const plainDir = path.join(root, 'plain');
  const plainRuns = path.join(root, 'plain-runs');
  await fs.mkdir(plainDir, { recursive: true });
  await fs.writeFile(path.join(plainDir, 'x.txt'), 'x\n', 'utf8');
  const plainSnapshot = await captureWorkspaceSnapshot({ workDir: plainDir, runsDir: plainRuns, snapshotId: 'no-git' });
  assert.equal(plainSnapshot.isGitRepo, false);
  const plainResult = await rollbackWorkspaceSnapshot({ workDir: plainDir, runsDir: plainRuns, snapshotId: 'no-git' });
  assert.equal(plainResult.isGitRepo, false);
  assert.equal(await fs.readFile(path.join(plainDir, 'x.txt'), 'utf8'), 'x\n');
});
