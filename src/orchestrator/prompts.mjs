function buildPlanningPrompt(reqDir) {
  const base = `.workflow/reqs/${reqDir}`;
  return [
    '你是需求规划代理，请在当前工作区完成规划拆解。',
    `请先阅读 ${base}/02-prd.md 与 ${base}/01-research.md（若 01 不存在则只读 02）。`,
    `请创建 ${base}/03-plan.md，并在 ${base}/tasks/ 下创建 T01.md 到 Tnn.md。`,
    '每个任务书必须以 YAML frontmatter 开始，至少包含：depends_on（数组，无依赖写 []）、allowed_globs（允许修改的文件路径数组，尽量精确，互不依赖的任务之间不得重叠）、ac（覆盖的 AC 编号数组）、verify（对象数组，每项 { name, argv: ["命令","参数"], expect: exit0, timeout_seconds: 60, optional: false }）；frontmatter 之后按章节写改动步骤与自测说明，任务按可独立验收的粒度拆分。',
    '仅引用相对路径，不要修改 02-prd.md，不要创建其他交付物。',
  ].join(' ');
}

function buildVerificationPrompt(reqDir, taskIds) {
  const base = `.workflow/reqs/${reqDir}`;
  const reportList = taskIds.length > 0
    ? taskIds.map((taskId) => `${base}/runs/${taskId}-report.md`).join('、')
    : `${base}/runs/ 下的任务报告`;
  return [
    '你是独立验收代理，请对当前需求执行独立验收。',
    `验收依据：${base}/02-prd.md、${base}/03-plan.md，以及任务报告 ${reportList}。`,
    '请执行必要的自测命令并逐条核对验收标准。',
    `若 ${base}/runs/verify-evidence.json 存在，请先读取其中的客观命令验收结果，并在 04-verify.md 中引用（命令、退出码与失败尾部）。`,
    `将结论写入 ${base}/04-verify.md，文件必须以 YAML 头开始，status 只能为 PASSED、FAILED 或 BLOCKED。`,
    '若为 FAILED，必须列出未通过的 AC-xx、关联任务编号 Txx 及精确返工意见。',
    '不要修改源码，不要创建其他文件，仅引用相对路径。',
  ].join(' ');
}

function buildPlanningRetryPrompt(reqDir) {
  const base = `.workflow/reqs/${reqDir}`;
  return [
    '你是需求规划代理。上一轮规划会话超时中断，可能已留下半成品。',
    `请先检查 ${base}/03-plan.md 与 ${base}/tasks/ 下已有的任务书，保留其中有效内容，只补全缺失或为空的部分。`,
    `最终 ${base}/03-plan.md 必须完整，${base}/tasks/ 下至少有一个非空的 Txx.md 任务书。`,
    '每个任务书必须以 YAML frontmatter 开始，至少包含：depends_on（数组，无依赖写 []）、allowed_globs（允许修改的文件路径数组，尽量精确，互不依赖的任务之间不得重叠）、ac（覆盖的 AC 编号数组）、verify（对象数组，每项 { name, argv: ["命令","参数"], expect: exit0, timeout_seconds: 60, optional: false }）；frontmatter 之后按章节写改动步骤与自测说明，任务按可独立验收的粒度拆分。',
    '仅引用相对路径，不要修改 02-prd.md，不要创建其他交付物。',
  ].join(' ');
}

function buildVerificationRetryPrompt(reqDir, taskIds) {
  const base = `.workflow/reqs/${reqDir}`;
  const reportList = taskIds.length > 0
    ? taskIds.map((taskId) => `${base}/runs/${taskId}-report.md`).join('、')
    : `${base}/runs/ 下的任务报告`;
  return [
    '你是独立验收代理。上一轮验收会话超时中断，可能已留下半成品。',
    `请先检查 ${base}/04-verify.md 中已有内容，保留有效结论，只补全缺失部分，不要从头重写。`,
    `验收依据：${base}/02-prd.md、${base}/03-plan.md，以及任务报告 ${reportList}。`,
    '请执行必要的自测命令并逐条核对验收标准。',
    `若 ${base}/runs/verify-evidence.json 存在，请先读取其中的客观命令验收结果，并在 04-verify.md 中引用（命令、退出码与失败尾部）。`,
    `最终 ${base}/04-verify.md 必须以 YAML 头开始，status 只能为 PASSED、FAILED 或 BLOCKED。`,
    '若为 FAILED，必须列出未通过的 AC-xx、关联任务编号 Txx 及精确返工意见。',
    '不要修改源码，不要创建其他文件，仅引用相对路径。',
  ].join(' ');
}



export {
  buildPlanningPrompt,
  buildVerificationPrompt,
  buildPlanningRetryPrompt,
  buildVerificationRetryPrompt,
};
