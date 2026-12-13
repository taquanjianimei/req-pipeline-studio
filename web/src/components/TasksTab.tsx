import * as React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { stageBadgeTone } from '@/lib/utils';
import { LiveConsole } from '@/components/PipelinePanel';
import type { LogEvent, ProviderInfo, ReqConfig, TaskItem } from '@/types/studio';

interface TasksTabProps {
  tasks: TaskItem[];
  config: ReqConfig;
  providers: ProviderInfo[];
  dshProviders: string[];
  dshModelsByProvider: Record<string, string[]>;
  logs: LogEvent[];
  activeJobId: string | null;
  onNewTask: () => void;
  onRunTask: (task: TaskItem) => void;
  onOpenFeedback: (task: TaskItem) => void;
  onOpenTaskModel: (task: TaskItem) => void;
  onSaveConfig: (cfg: ReqConfig) => Promise<void>;
  onClearLogs: () => void;
  onCopyLogs: () => void;
  onKillJob: () => void;
}

const DEFAULT_VALUE = '__default__';

export function TasksTab({
  tasks,
  config,
  providers,
  dshProviders,
  dshModelsByProvider,
  logs,
  activeJobId,
  onNewTask,
  onRunTask,
  onOpenFeedback,
  onOpenTaskModel,
  onSaveConfig,
  onClearLogs,
  onCopyLogs,
  onKillJob,
}: TasksTabProps) {
  const [draft, setDraft] = React.useState<ReqConfig>(config);
  const [saving, setSaving] = React.useState(false);
  const [configOpen, setConfigOpen] = React.useState(true);

  React.useEffect(() => {
    setDraft(config);
  }, [config]);

  const activeProvider = draft.dshProvider || dshProviders[0] || '';
  const rawModels = activeProvider ? dshModelsByProvider[activeProvider] : [];
  const modelOptions = Array.isArray(rawModels) ? rawModels : [];
  const providerIds = providers.map((p) => p.id);

  const planningProvider = draft.stages?.planning?.provider || '';
  const verifyProvider = draft.stages?.verify?.provider || '';

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSaveConfig(draft);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]">
        <div className="flex items-center justify-between border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold text-[var(--gray-12)]">子任务列表</span>
            <Badge tone="draft">{tasks.length}</Badge>
          </div>
          <Button variant="primary" size="sm" onClick={onNewTask}>
            新建子任务
          </Button>
        </div>

        {tasks.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--gray-10)]">暂无子任务</div>
        ) : (
          <div className="divide-y-[0.5px] divide-[var(--gray-6)]">
            {tasks.map((t) => (
              <div
                key={t.id || t.file}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors duration-[250ms] ease-out hover:bg-[var(--gray-2)]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[12px] font-semibold text-[var(--gray-12)]">
                      {t.id}
                    </span>
                    <Badge tone={stageBadgeTone(t.status)}>{t.status || 'PENDING'}</Badge>
                    {t.dshModel && <Badge tone="cyan">{t.dshModel}</Badge>}
                    {(t.scopeViolations?.length || 0) > 0 && (
                      <Badge tone="error">越界 {t.scopeViolations!.length}</Badge>
                    )}
                  </div>
                  <div className="mt-1 text-[14px] text-[var(--gray-12)]">
                    {t.title || t.file}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-3 text-[12px] tabular-nums text-[var(--gray-10)]">
                    <span>尝试 {t.attempts ?? 0}</span>
                    <span>Tok {Number(t.tokens || 0).toLocaleString()}</span>
                    {t.dshProvider && <span className="font-mono">{t.dshProvider}</span>}
                    {t.allowedFiles && t.allowedFiles.length > 0 && (
                      <span>边界文件 {t.allowedFiles.length} 个</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" size="sm" onClick={() => onOpenTaskModel(t)}>
                    模型
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => onOpenFeedback(t)}>
                    返工意见
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => onRunTask(t)}>
                    运行 dsh
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]">
        <div className="flex items-center justify-between border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2.5">
          <button
            type="button"
            onClick={() => setConfigOpen((v) => !v)}
            className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--gray-12)] cursor-pointer"
          >
            {configOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-[var(--gray-10)]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-[var(--gray-10)]" />
            )}
            <span>需求执行配置</span>
          </button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={saving}>
            {saving ? '保存中' : '保存配置'}
          </Button>
        </div>

        {configOpen && (
          <div className="grid grid-cols-3 gap-4 p-4 max-lg:grid-cols-2 max-md:grid-cols-1">
            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 通道</span>
              <Select
                value={draft.dshProvider || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({
                    ...p,
                    dshProvider: v === DEFAULT_VALUE ? '' : v,
                    dshModel: '',
                  }))
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="默认通道" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>默认通道</SelectItem>
                  {dshProviders.map((prov) => (
                    <SelectItem key={prov} value={prov}>
                      {prov}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 模型</span>
              <Select
                value={draft.dshModel || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({ ...p, dshModel: v === DEFAULT_VALUE ? '' : v }))
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="默认模型" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>默认模型</SelectItem>
                  {modelOptions.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 推理强度</span>
              <Select
                value={draft.dshEffort || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({ ...p, dshEffort: v === DEFAULT_VALUE ? '' : v }))
                }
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

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>agy 模型</span>
              <Input
                value={draft.agyModel || ''}
                placeholder="默认模型"
                onChange={(e) => setDraft((p) => ({ ...p, agyModel: e.target.value }))}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>agy 推理强度</span>
              <Select
                value={draft.agyEffort || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({ ...p, agyEffort: v === DEFAULT_VALUE ? '' : v }))
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="默认" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>默认</SelectItem>
                  {['low', 'medium', 'high', 'xhigh', 'max'].map((ef) => (
                    <SelectItem key={ef} value={ef}>
                      {ef}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>agy 超时（分钟）</span>
              <Input
                type="number"
                min={1}
                max={120}
                value={draft.agyTimeoutMinutes ?? ''}
                placeholder="默认 20"
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    agyTimeoutMinutes: e.target.value ? Number(e.target.value) : null,
                  }))
                }
              />
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>规划阶段适配器</span>
              <Select
                value={planningProvider || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({
                    ...p,
                    stages: {
                      ...(p.stages || {}),
                      planning: v === DEFAULT_VALUE ? {} : { provider: v },
                    },
                  }))
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="默认 (agy)" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>默认 (agy)</SelectItem>
                  {providerIds.map((id) => (
                    <SelectItem key={id} value={id}>
                      {id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>验收阶段适配器</span>
              <Select
                value={verifyProvider || DEFAULT_VALUE}
                onValueChange={(v) =>
                  setDraft((p) => ({
                    ...p,
                    stages: {
                      ...(p.stages || {}),
                      verify: v === DEFAULT_VALUE ? {} : { provider: v },
                    },
                  }))
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="默认 (agy)" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>默认 (agy)</SelectItem>
                  {providerIds.map((id) => (
                    <SelectItem key={id} value={id}>
                      {id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>最大并行子任务数 (1–4)</span>
              <Input
                type="number"
                min={1}
                max={4}
                value={draft.maxParallelTasks ?? ''}
                placeholder="默认 1"
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    maxParallelTasks: e.target.value ? Number(e.target.value) : null,
                  }))
                }
              />
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 空闲超时（秒）</span>
              <Input
                type="number"
                min={30}
                max={1800}
                value={draft.dshIdleTimeoutSeconds ?? ''}
                placeholder="默认 300"
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    dshIdleTimeoutSeconds: e.target.value ? Number(e.target.value) : null,
                  }))
                }
              />
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>dsh 硬超时（秒）</span>
              <Input
                type="number"
                min={60}
                max={5400}
                value={draft.dshHardTimeoutSeconds ?? ''}
                placeholder="默认 1200"
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    dshHardTimeoutSeconds: e.target.value ? Number(e.target.value) : null,
                  }))
                }
              />
            </label>

            <label className="flex flex-col gap-1.5 text-[12px] text-[var(--gray-11)]">
              <span>文件边界门禁</span>
              <Select
                value={draft.scopeEnforcement || 'warn'}
                onValueChange={(v) => setDraft((p) => ({ ...p, scopeEnforcement: v }))}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="warn">仅告警 (warn)</SelectItem>
                  <SelectItem value="strict">严格拦截 (strict)</SelectItem>
                </SelectContent>
              </Select>
            </label>

            <div className="flex items-center justify-between rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2">
              <span className="text-[12px] text-[var(--gray-12)]">启用自动自愈</span>
              <Switch
                checked={draft.autoSelfHeal !== false}
                onCheckedChange={(checked) => setDraft((p) => ({ ...p, autoSelfHeal: checked }))}
              />
            </div>
          </div>
        )}
      </div>

      <LiveConsole
        logs={logs}
        activeJobId={activeJobId}
        onClearLogs={onClearLogs}
        onCopyLogs={onCopyLogs}
        onKillJob={onKillJob}
      />
    </div>
  );
}
