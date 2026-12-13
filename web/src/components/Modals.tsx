import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { DshChannel, ProviderInfo, ReqConfig, TaskItem } from '@/types/studio';

const DEFAULT_VALUE = '__default__';

export function AddWorkspaceDialog({
  open,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSubmit: (dirPath: string) => Promise<void>;
}) {
  const [dirPath, setDirPath] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dirPath.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(dirPath.trim());
      setDirPath('');
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>添加本地代码仓库</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>仓库绝对路径</span>
              <Input
                autoFocus
                value={dirPath}
                onChange={(e) => setDirPath(e.target.value)}
                placeholder="例如 D:\workspace\my-project"
                className="font-mono"
              />
            </label>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting || !dirPath.trim()}>
              {submitting ? '添加中' : '添加'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewReqDialog({
  open,
  onOpenChange,
  dshProviders,
  dshModelsByProvider,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  dshProviders: string[];
  dshModelsByProvider: Record<string, string[]>;
  onSubmit: (payload: {
    reqDir: string;
    title: string;
    createBranch: boolean;
    worktreePath: string;
    advancedConfig: ReqConfig;
  }) => Promise<void>;
}) {
  const [reqDir, setReqDir] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [createBranch, setCreateBranch] = React.useState(false);
  const [worktreePath, setWorktreePath] = React.useState('');
  const [dshProvider, setDshProvider] = React.useState('');
  const [dshModel, setDshModel] = React.useState('');
  const [dshEffort, setDshEffort] = React.useState('');
  const [agyModel, setAgyModel] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const models = Array.isArray(dshModelsByProvider[dshProvider])
    ? dshModelsByProvider[dshProvider]
    : [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqDir.trim() || !title.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit({
        reqDir: reqDir.trim(),
        title: title.trim(),
        createBranch,
        worktreePath: worktreePath.trim(),
        advancedConfig: {
          dshProvider: dshProvider || undefined,
          dshModel: dshModel || undefined,
          dshEffort: dshEffort || undefined,
          agyModel: agyModel.trim() || undefined,
        },
      });
      setReqDir('');
      setTitle('');
      setWorktreePath('');
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(560px,calc(100vw-32px))]">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>新建需求</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>需求目录名</span>
              <Input
                autoFocus
                value={reqDir}
                onChange={(e) => setReqDir(e.target.value)}
                placeholder="例如 REQ-001-user-auth"
                className="font-mono"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>需求标题</span>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="简要描述需求目标"
              />
            </label>
            <div className="flex items-center justify-between rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2">
              <span className="text-[12px] text-[var(--gray-12)]">自动创建独立 Git 分支</span>
              <Switch checked={createBranch} onCheckedChange={setCreateBranch} />
            </div>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>Worktree 路径（可选）</span>
              <Input
                value={worktreePath}
                onChange={(e) => setWorktreePath(e.target.value)}
                placeholder="留空则在当前目录初始化"
                className="font-mono"
              />
            </label>
            <details className="rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3">
              <summary className="cursor-pointer text-[12px] font-medium text-[var(--gray-12)]">
                高级模型配置（可选）
              </summary>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-[12px] text-[var(--gray-11)]">
                  <span>dsh 通道</span>
                  <Select
                    value={dshProvider || DEFAULT_VALUE}
                    onValueChange={(v) => {
                      setDshProvider(v === DEFAULT_VALUE ? '' : v);
                      setDshModel('');
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="默认通道" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_VALUE}>默认通道</SelectItem>
                      {dshProviders.map((p) => (
                        <SelectItem key={p} value={p}>
                          {p}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-[var(--gray-11)]">
                  <span>dsh 模型</span>
                  <Select
                    value={dshModel || DEFAULT_VALUE}
                    onValueChange={(v) => setDshModel(v === DEFAULT_VALUE ? '' : v)}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="默认模型" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_VALUE}>默认模型</SelectItem>
                      {models.map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-[var(--gray-11)]">
                  <span>dsh 推理强度</span>
                  <Select
                    value={dshEffort || DEFAULT_VALUE}
                    onValueChange={(v) => setDshEffort(v === DEFAULT_VALUE ? '' : v)}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="默认" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_VALUE}>默认</SelectItem>
                      {['off', 'low', 'medium', 'high', 'max'].map((ef) => (
                        <SelectItem key={ef} value={ef}>
                          {ef}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-[var(--gray-11)]">
                  <span>agy 模型</span>
                  <Input
                    value={agyModel}
                    onChange={(e) => setAgyModel(e.target.value)}
                    placeholder="默认"
                  />
                </label>
              </div>
            </details>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={submitting || !reqDir.trim() || !title.trim()}
            >
              {submitting ? '创建中' : '创建'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewTaskDialog({
  open,
  onOpenChange,
  dshProviders,
  dshModelsByProvider,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  dshProviders: string[];
  dshModelsByProvider: Record<string, string[]>;
  onSubmit: (payload: {
    taskId: string;
    title: string;
    acIds: string;
    allowedFiles: string;
    dshProvider?: string;
    dshModel?: string;
    dshEffort?: string;
  }) => Promise<void>;
}) {
  const [taskId, setTaskId] = React.useState('T01');
  const [title, setTitle] = React.useState('');
  const [acIds, setAcIds] = React.useState('AC-01');
  const [allowedFiles, setAllowedFiles] = React.useState('');
  const [dshProvider, setDshProvider] = React.useState('');
  const [dshModel, setDshModel] = React.useState('');
  const [dshEffort, setDshEffort] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const models = Array.isArray(dshModelsByProvider[dshProvider])
    ? dshModelsByProvider[dshProvider]
    : [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskId.trim() || !title.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit({
        taskId: taskId.trim(),
        title: title.trim(),
        acIds: acIds.trim(),
        allowedFiles: allowedFiles.trim(),
        dshProvider: dshProvider || undefined,
        dshModel: dshModel || undefined,
        dshEffort: dshEffort || undefined,
      });
      setTitle('');
      setAllowedFiles('');
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>新建子任务</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
                <span>任务编号</span>
                <Input
                  autoFocus
                  value={taskId}
                  onChange={(e) => setTaskId(e.target.value)}
                  placeholder="例如 T01"
                  className="font-mono"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
                <span>关联验收标准</span>
                <Input
                  value={acIds}
                  onChange={(e) => setAcIds(e.target.value)}
                  placeholder="例如 AC-01, AC-02"
                  className="font-mono"
                />
              </label>
            </div>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>子任务标题</span>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如 补充接口单测"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>允许修改的文件（每行或逗号分隔）</span>
              <Textarea
                rows={3}
                value={allowedFiles}
                onChange={(e) => setAllowedFiles(e.target.value)}
                placeholder="例如 src/routes/reqs.mjs"
                className="font-mono text-[12px]"
              />
            </label>
            <details className="rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3">
              <summary className="cursor-pointer text-[12px] font-medium text-[var(--gray-12)]">
                任务级模型覆盖（可选）
              </summary>
              <div className="mt-3 grid grid-cols-3 gap-2">
                <Select
                  value={dshProvider || DEFAULT_VALUE}
                  onValueChange={(v) => {
                    setDshProvider(v === DEFAULT_VALUE ? '' : v);
                    setDshModel('');
                  }}
                >
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue placeholder="默认通道" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_VALUE}>默认通道</SelectItem>
                    {dshProviders.map((p) => (
                      <SelectItem key={p} value={p}>
                        {p}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={dshModel || DEFAULT_VALUE}
                  onValueChange={(v) => setDshModel(v === DEFAULT_VALUE ? '' : v)}
                >
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue placeholder="默认模型" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_VALUE}>默认模型</SelectItem>
                    {models.map((m) => (
                      <SelectItem key={m} value={m}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={dshEffort || DEFAULT_VALUE}
                  onValueChange={(v) => setDshEffort(v === DEFAULT_VALUE ? '' : v)}
                >
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue placeholder="默认强度" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_VALUE}>默认强度</SelectItem>
                    {['off', 'low', 'medium', 'high', 'max'].map((ef) => (
                      <SelectItem key={ef} value={ef}>
                        {ef}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </details>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={submitting || !taskId.trim() || !title.trim()}
            >
              {submitting ? '创建中' : '创建'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TaskFeedbackDialog({
  task,
  onClose,
  onSubmit,
}: {
  task: TaskItem | null;
  onClose: () => void;
  onSubmit: (taskId: string, feedback: string) => Promise<void>;
}) {
  const [text, setText] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (task) setText('');
  }, [task]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task || !text.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(task.id, text.trim());
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={Boolean(task)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>发送返工意见 ({task?.id})</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Textarea
              autoFocus
              rows={5}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="输入需要修正的问题或补充要求"
              className="text-[12px]"
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting || !text.trim()}>
              {submitting ? '提交中' : '写入返工意见'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TaskModelDialog({
  task,
  reqConfig,
  dshProviders,
  dshModelsByProvider,
  onClose,
  onSubmit,
}: {
  task: TaskItem | null;
  reqConfig: ReqConfig;
  dshProviders: string[];
  dshModelsByProvider: Record<string, string[]>;
  onClose: () => void;
  onSubmit: (
    taskId: string,
    override: { dshProvider?: string; dshModel?: string; dshEffort?: string },
  ) => Promise<void>;
}) {
  const [provider, setProvider] = React.useState('');
  const [model, setModel] = React.useState('');
  const [effort, setEffort] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (task) {
      setProvider(task.dshProvider || '');
      setModel(task.dshModel || '');
      setEffort(task.dshEffort || '');
    }
  }, [task]);

  const rawModels = provider ? dshModelsByProvider[provider] : [];
  const models = Array.isArray(rawModels) ? rawModels : [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task) return;
    setSubmitting(true);
    try {
      await onSubmit(task.id, { dshProvider: provider, dshModel: model, dshEffort: effort });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const handleClear = async () => {
    if (!task) return;
    setSubmitting(true);
    try {
      await onSubmit(task.id, { dshProvider: '', dshModel: '', dshEffort: '' });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={Boolean(task)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>子任务模型覆盖 ({task?.id})</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <div className="rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2 font-mono text-[12px] text-[var(--gray-11)]">
              需求默认：{reqConfig.dshProvider || 'compc'} / {reqConfig.dshModel || '默认模型'} /{' '}
              {reqConfig.dshEffort || '默认强度'}
            </div>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 通道</span>
              <Select
                value={provider || DEFAULT_VALUE}
                onValueChange={(v) => {
                  setProvider(v === DEFAULT_VALUE ? '' : v);
                  setModel('');
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="继承需求默认" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>继承需求默认</SelectItem>
                  {dshProviders.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>模型</span>
              <Select
                value={model || DEFAULT_VALUE}
                onValueChange={(v) => setModel(v === DEFAULT_VALUE ? '' : v)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="继承需求默认" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>继承需求默认</SelectItem>
                  {models.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>推理强度</span>
              <Select
                value={effort || DEFAULT_VALUE}
                onValueChange={(v) => setEffort(v === DEFAULT_VALUE ? '' : v)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="继承需求默认" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>继承需求默认</SelectItem>
                  {['off', 'low', 'medium', 'high', 'max'].map((ef) => (
                    <SelectItem key={ef} value={ef}>
                      {ef}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </DialogBody>
          <DialogFooter className="justify-between">
            <Button variant="ghost" size="sm" onClick={handleClear} disabled={submitting}>
              恢复默认
            </Button>
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button type="submit" variant="primary" disabled={submitting}>
                {submitting ? '保存中' : '保存'}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProvidersDialog({
  open,
  onOpenChange,
  providers,
  dshChannels,
  onProbeProviders,
  onRefreshChannels,
  onSaveChannel,
  onDeleteChannel,
  onProbeChannelModels,
  onAddCustomProvider,
  onDeleteCustomProvider,
  onInstallShortcut,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  providers: ProviderInfo[];
  dshChannels: Record<string, DshChannel>;
  onProbeProviders: () => Promise<void>;
  onRefreshChannels: () => Promise<void>;
  onSaveChannel: (payload: {
    channel: string;
    baseURL: string;
    protocol: string;
    apiKey?: string;
    apiKeyEnv?: string;
    models: string[];
  }) => Promise<void>;
  onDeleteChannel: (channel: string) => Promise<void>;
  onProbeChannelModels: (payload: {
    baseURL: string;
    protocol: string;
    apiKey?: string;
    apiKeyEnv?: string;
  }) => Promise<string[]>;
  onAddCustomProvider: (payload: {
    id: string;
    name: string;
    command: string;
    argsTemplate: string[];
  }) => Promise<void>;
  onDeleteCustomProvider: (id: string) => Promise<void>;
  onInstallShortcut: () => Promise<void>;
}) {
  const [probing, setProbing] = React.useState(false);
  const [installing, setInstalling] = React.useState(false);

  // Add DSH channel form
  const [chName, setChName] = React.useState('');
  const [chUrl, setChUrl] = React.useState('');
  const [chProtocol, setChProtocol] = React.useState('openai-chat');
  const [chKey, setChKey] = React.useState('');
  const [chKeyEnv, setChKeyEnv] = React.useState('');
  const [chModels, setChModels] = React.useState('');
  const [probingCh, setProbingCh] = React.useState(false);

  // Add custom CLI provider form
  const [cpId, setCpId] = React.useState('');
  const [cpName, setCpName] = React.useState('');
  const [cpCmd, setCpCmd] = React.useState('');
  const [cpArgs, setCpArgs] = React.useState('');

  const handleProbe = async () => {
    setProbing(true);
    try {
      await onProbeProviders();
    } finally {
      setProbing(false);
    }
  };

  const handleShortcut = async () => {
    setInstalling(true);
    try {
      await onInstallShortcut();
    } finally {
      setInstalling(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(680px,calc(100vw-32px))]">
        <DialogHeader>
          <DialogTitle>适配器与 dsh 通道</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {/* Providers */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--gray-12)]">代理适配器</span>
              <Button variant="ghost" size="sm" onClick={handleProbe} disabled={probing}>
                {probing ? '探活中...' : '探活全部'}
              </Button>
            </div>
            <div className="divide-y-[0.5px] divide-[var(--gray-6)] overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)]">
              {providers.length === 0 ? (
                <div className="p-3 text-[12px] text-[var(--gray-10)]">暂无适配器信息</div>
              ) : (
                providers.map((p) => {
                  const isOk = (p as any).health ? Boolean((p as any).health.available) : p.available !== false;
                  return (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 bg-[var(--gray-1)] px-3 py-2 text-[12px]"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-semibold text-[var(--gray-12)]">
                          {p.id}
                        </span>
                        {p.name && p.name !== p.id && (
                          <span className="ml-2 text-[var(--gray-11)]">{p.name}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge tone={isOk ? 'passed' : 'error'}>{isOk ? '可用' : '不可用'}</Badge>
                        {p.builtin === false && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void onDeleteCustomProvider(p.id)}
                          >
                            删除
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* DSH Channels */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--gray-12)]">dsh 模型通道</span>
              <Button variant="ghost" size="sm" onClick={() => void onRefreshChannels()}>
                刷新通道
              </Button>
            </div>
            <div className="divide-y-[0.5px] divide-[var(--gray-6)] overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)]">
              {Object.entries(dshChannels).length === 0 ? (
                <div className="p-3 text-[12px] text-[var(--gray-10)]">暂无通道配置</div>
              ) : (
                Object.entries(dshChannels).map(([name, ch]) => (
                  <div
                    key={name}
                    className="flex flex-col gap-1.5 bg-[var(--gray-1)] px-3 py-2 text-[12px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono font-semibold text-[var(--gray-12)]">
                          {name}
                        </span>
                        <Badge tone={(ch as any).reachable ? 'passed' : 'draft'}>
                          {(ch as any).reachable ? '可达' : '未连通'}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono text-[var(--gray-10)]">
                          {ch.baseURL || '-'}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void onDeleteChannel(name)}
                        >
                          删除
                        </Button>
                      </div>
                    </div>
                    {Array.isArray(ch.models) && ch.models.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {ch.models.map((m) => (
                          <Badge key={m} tone="draft">
                            {m}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Add / Update DSH Channel */}
          <details className="rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3">
            <summary className="cursor-pointer text-[12px] font-medium text-[var(--gray-12)]">
              添加或更新 dsh 通道
            </summary>
            <div className="mt-3 grid grid-cols-2 gap-2.5">
              <Input
                value={chName}
                onChange={(e) => setChName(e.target.value)}
                placeholder="通道名 (如 deepseek)"
                className="font-mono"
              />
              <Select value={chProtocol} onValueChange={setChProtocol}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai-chat">openai-chat</SelectItem>
                  <SelectItem value="openai-responses">openai-responses</SelectItem>
                  <SelectItem value="anthropic">anthropic</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={chUrl}
                onChange={(e) => setChUrl(e.target.value)}
                placeholder="Base URL (如 https://api.example.com/v1)"
                className="col-span-2 font-mono"
              />
              <Input
                type="password"
                value={chKey}
                onChange={(e) => setChKey(e.target.value)}
                placeholder="API Key（可选）"
                className="font-mono"
              />
              <Input
                value={chKeyEnv}
                onChange={(e) => setChKeyEnv(e.target.value)}
                placeholder="环境变量名（如 DEEPSEEK_API_KEY）"
                className="font-mono"
              />
              <Input
                value={chModels}
                onChange={(e) => setChModels(e.target.value)}
                placeholder="模型列表，逗号分隔"
                className="col-span-2 font-mono"
              />
              <div className="col-span-2 flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!chUrl.trim() || probingCh}
                  onClick={async () => {
                    setProbingCh(true);
                    try {
                      const ids = await onProbeChannelModels({
                        baseURL: chUrl.trim(),
                        protocol: chProtocol,
                        apiKey: chKey.trim() || undefined,
                        apiKeyEnv: chKeyEnv.trim() || undefined,
                      });
                      if (ids.length) setChModels(ids.join(', '));
                    } finally {
                      setProbingCh(false);
                    }
                  }}
                >
                  {probingCh ? '探测中...' : '探测远端模型'}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!chName.trim() || !chUrl.trim()}
                  onClick={async () => {
                    await onSaveChannel({
                      channel: chName.trim(),
                      baseURL: chUrl.trim(),
                      protocol: chProtocol,
                      apiKey: chKey.trim() || undefined,
                      apiKeyEnv: chKeyEnv.trim() || undefined,
                      models: chModels
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    });
                    setChName('');
                    setChUrl('');
                    setChKey('');
                    setChKeyEnv('');
                    setChModels('');
                  }}
                >
                  保存通道
                </Button>
              </div>
            </div>
          </details>

          {/* Add Custom CLI Provider */}
          <details className="rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3">
            <summary className="cursor-pointer text-[12px] font-medium text-[var(--gray-12)]">
              添加自定义 CLI 适配器
            </summary>
            <div className="mt-3 grid grid-cols-2 gap-2.5">
              <Input
                value={cpId}
                onChange={(e) => setCpId(e.target.value)}
                placeholder="适配器 ID (如 my-agent)"
                className="font-mono"
              />
              <Input
                value={cpName}
                onChange={(e) => setCpName(e.target.value)}
                placeholder="显示名称"
              />
              <Input
                value={cpCmd}
                onChange={(e) => setCpCmd(e.target.value)}
                placeholder="可执行命令 (如 claude)"
                className="font-mono"
              />
              <Input
                value={cpArgs}
                onChange={(e) => setCpArgs(e.target.value)}
                placeholder="参数模板，空格分隔"
                className="font-mono"
              />
              <div className="col-span-2 flex justify-end">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!cpId.trim() || !cpCmd.trim()}
                  onClick={async () => {
                    await onAddCustomProvider({
                      id: cpId.trim(),
                      name: cpName.trim() || cpId.trim(),
                      command: cpCmd.trim(),
                      argsTemplate: cpArgs.split(/\s+/).filter(Boolean),
                    });
                    setCpId('');
                    setCpName('');
                    setCpCmd('');
                    setCpArgs('');
                  }}
                >
                  添加适配器
                </Button>
              </div>
            </div>
          </details>
        </DialogBody>
        <DialogFooter className="justify-between">
          <Button variant="ghost" size="sm" onClick={handleShortcut} disabled={installing}>
            {installing ? '创建中...' : '桌面快捷方式'}
          </Button>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
