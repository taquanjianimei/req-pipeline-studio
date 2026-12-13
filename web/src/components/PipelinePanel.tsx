import * as React from 'react';
import { ArrowDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn, formatDuration, stageBadgeTone } from '@/lib/utils';
import type { LogEvent, PipelineRun, SnapshotItem } from '@/types/studio';

const PHASES = [
  { key: 'PREFLIGHT', label: '预检', hint: 'PREFLIGHT' },
  { key: 'PLANNING', label: '规划', hint: 'agy' },
  { key: 'EXECUTING_TASKS', altKey: 'EXECUTING', label: '编码', hint: 'dsh' },
  { key: 'VERIFYING', label: '验收', hint: 'agy' },
  { key: 'TERMINAL', altKey: 'DONE', label: '完成', hint: '-' },
];

type LogFilter = 'all' | 'error' | 'agy' | 'dsh';

interface PipelinePanelProps {
  pipeline: PipelineRun | null;
  snapshots: SnapshotItem[];
  onClaimResume: () => void;
  onRefreshSnapshots: () => void;
  onRollbackSnapshot: (id: string) => void;
  onOpenLogs?: () => void;
}

export function PipelinePanel({
  pipeline,
  snapshots,
  onClaimResume,
  onRefreshSnapshots,
  onRollbackSnapshot,
  onOpenLogs,
}: PipelinePanelProps) {
  const [nowMs, setNowMs] = React.useState(() => Date.now());

  React.useEffect(() => {
    if (pipeline?.status !== 'running') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pipeline?.status]);

  if (!pipeline && snapshots.length === 0) return null;

  const elapsedSec = pipeline?.startedAt
    ? ((pipeline.finishedAt ? Date.parse(pipeline.finishedAt) : nowMs) -
        Date.parse(pipeline.startedAt)) /
      1000
    : 0;
  const idleSec =
    pipeline?.status === 'running' && pipeline.lastActivityAt
      ? (nowMs - Date.parse(pipeline.lastActivityAt)) / 1000
      : null;

  const activePhaseIdx = PHASES.findIndex(
    (p) => p.key === pipeline?.phase || p.altKey === pipeline?.phase,
  );

  return (
    <div className="flex flex-col gap-2.5 rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-3">
      {pipeline && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-semibold text-[var(--gray-12)]">流水线状态</span>
              <Badge tone={stageBadgeTone(pipeline.status)}>{pipeline.status}</Badge>
              {pipeline.mode && (
                <span className="text-[12px] text-[var(--gray-11)]">{pipeline.mode}</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3.5 font-mono text-[12px] tabular-nums text-[var(--gray-11)]">
              <span>
                子任务{' '}
                <strong className="font-semibold text-[var(--gray-12)]">
                  {pipeline.completedTasks ?? 0}/{pipeline.totalTasks ?? 0}
                </strong>
              </span>
              <span>
                返工{' '}
                <strong className="font-semibold text-[var(--gray-12)]">
                  {pipeline.reworkRound ?? 0}/{pipeline.maxReworkRounds ?? 2}
                </strong>
              </span>
              <span>
                耗时{' '}
                <strong className="font-semibold text-[var(--gray-12)]">
                  {formatDuration(elapsedSec)}
                </strong>
              </span>
              {idleSec !== null && (
                <span>
                  空闲{' '}
                  <strong className="font-semibold text-[var(--gray-12)]">
                    {formatDuration(idleSec)}
                  </strong>
                </span>
              )}
              {onOpenLogs && (
                <Button variant="ghost" size="sm" onClick={onOpenLogs} className="font-sans">
                  查看日志
                </Button>
              )}
            </div>
          </div>

          {pipeline.restarting && (
            <div className="rounded-[4px] border-[0.5px] border-[var(--amber-6)] bg-[var(--amber-3)] px-2.5 py-2 text-[12px] text-[var(--amber-11)]">
              服务正在重启，等待恢复续跑…
            </div>
          )}

          {pipeline.pendingResume && (
            <div className="flex items-center justify-between gap-2.5 rounded-[4px] border-[0.5px] border-[var(--amber-6)] bg-[var(--amber-3)] px-2.5 py-2 text-[12px] text-[var(--amber-11)]">
              <span>
                检测到待确认的自愈续跑检查点
                {pipeline.pendingResume.reason ? `：${pipeline.pendingResume.reason}` : ''}
              </span>
              <Button variant="primary" size="sm" onClick={onClaimResume}>
                继续续跑
              </Button>
            </div>
          )}

          <div className="grid grid-cols-5 gap-2 max-lg:grid-cols-2 max-sm:grid-cols-1">
            {PHASES.map((ph, idx) => {
              const isDone =
                pipeline.status === 'PASSED' || (activePhaseIdx >= 0 && idx < activePhaseIdx);
              const isActive = pipeline.status === 'running' && idx === activePhaseIdx;
              const isBlocked =
                (pipeline.status === 'FAILED' || pipeline.status === 'BLOCKED') &&
                idx === activePhaseIdx;
              return (
                <div
                  key={ph.key}
                  className={cn(
                    'flex min-w-0 items-center gap-2 rounded-[4px] border-[0.5px] px-2.5 py-2 text-[12px]',
                    isDone && 'border-[var(--green-6)] bg-[var(--green-3)] text-[var(--green-11)]',
                    isActive &&
                      'border-[var(--accent-6)] bg-[var(--accent-3)] text-[var(--accent-11)]',
                    isBlocked && 'border-[var(--red-6)] bg-[var(--red-3)] text-[var(--red-11)]',
                    !isDone &&
                      !isActive &&
                      !isBlocked &&
                      'border-[var(--gray-6)] bg-[var(--gray-3)] text-[var(--gray-11)] opacity-80',
                  )}
                >
                  <span
                    className={cn(
                      'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] font-mono text-[12px] font-semibold tabular-nums',
                      isDone && 'bg-[var(--green-9)] text-white',
                      isActive && 'bg-[var(--accent-9)] text-white',
                      isBlocked && 'bg-[var(--red-9)] text-white',
                      !isDone && !isActive && !isBlocked && 'bg-[var(--gray-4)] text-[var(--gray-11)]',
                    )}
                  >
                    {idx + 1}
                  </span>
                  <span className="font-semibold whitespace-nowrap">{ph.label}</span>
                  <span className="ml-auto truncate font-mono text-[12px] opacity-80">
                    {ph.key === 'TERMINAL' && pipeline.status !== 'running'
                      ? pipeline.status
                      : ph.hint}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}

      {snapshots.length > 0 && (
        <div className="rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-3)] px-2.5 py-2 text-[12px]">
          <div className="flex items-center justify-between text-[var(--gray-11)]">
            <span>自愈前快照</span>
            <Button variant="ghost" size="sm" onClick={onRefreshSnapshots}>
              刷新
            </Button>
          </div>
          <div className="mt-1.5 flex flex-col gap-1">
            {snapshots.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-2 border-t-[0.5px] border-[var(--gray-6)] pt-1.5"
              >
                <span className="truncate font-mono text-[var(--gray-12)]">{s.id}</span>
                <Button variant="danger" size="sm" onClick={() => onRollbackSnapshot(s.id)}>
                  回滚
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

interface LiveConsoleProps {
  logs: LogEvent[];
  activeJobId: string | null;
  onClearLogs: () => void;
  onCopyLogs: () => void;
  onKillJob: () => void;
}

export function LiveConsole({
  logs,
  activeJobId,
  onClearLogs,
  onCopyLogs,
  onKillJob,
}: LiveConsoleProps) {
  const [logFilter, setLogFilter] = React.useState<LogFilter>('all');
  const [scrollPaused, setScrollPaused] = React.useState(false);
  const [fullscreen, setFullscreen] = React.useState(false);
  const consoleRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    const el = consoleRef.current;
    if (!el || scrollPaused) return;
    el.scrollTop = el.scrollHeight;
  }, [logs.length, scrollPaused]);

  const handleScroll = () => {
    const el = consoleRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
    setScrollPaused(!nearBottom);
  };

  const scrollToBottom = () => {
    const el = consoleRef.current;
    if (!el) return;
    setScrollPaused(false);
    el.scrollTop = el.scrollHeight;
  };

  return (
    <div
      className={cn(
        'console-box relative overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]',
        fullscreen && 'fixed inset-4 z-40 flex flex-col rounded-[8px] shadow-[var(--shadow-floating)]',
      )}
      data-log-filter={logFilter}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3.5 py-2">
        <div className="flex items-center gap-2 text-[14px] font-semibold text-[var(--gray-12)]">
          <span>实时日志</span>
          <span className="font-mono text-[12px] font-normal tabular-nums text-[var(--gray-11)]">
            {activeJobId ? `运行中 (${activeJobId.slice(0, 8)})` : logs.length > 0 ? `${logs.length} 行` : '空闲'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex overflow-hidden rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]">
            {(
              [
                { k: 'all', l: '全部' },
                { k: 'error', l: '错误' },
                { k: 'agy', l: 'agy' },
                { k: 'dsh', l: 'dsh' },
              ] as const
            ).map((f, i) => (
              <button
                key={f.k}
                type="button"
                onClick={() => setLogFilter(f.k)}
                className={cn(
                  'px-2 py-0.5 text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                  i < 3 && 'border-r-[0.5px] border-[var(--gray-6)]',
                  logFilter === f.k
                    ? 'bg-[var(--gray-3)] font-medium text-[var(--gray-12)]'
                    : 'text-[var(--gray-11)] hover:text-[var(--gray-12)]',
                )}
              >
                {f.l}
              </button>
            ))}
          </div>
          {activeJobId && (
            <Button variant="danger" size="sm" onClick={onKillJob}>
              中止
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onCopyLogs} disabled={logs.length === 0}>
            复制
          </Button>
          <Button variant="ghost" size="sm" onClick={onClearLogs}>
            清空
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setFullscreen((v) => !v)}>
            {fullscreen ? '退出全屏' : '全屏'}
          </Button>
        </div>
      </div>
      <div
        ref={consoleRef}
        onScroll={handleScroll}
        className={cn(
          'overflow-y-auto p-3.5 font-mono text-[12px] leading-relaxed',
          fullscreen ? 'flex-1' : 'min-h-[180px] max-h-[300px]',
        )}
      >
        {logs.length === 0 ? (
          <div className="py-4 text-[var(--gray-10)]">等待输出</div>
        ) : (
          logs.map((ev, i) => {
            const lvl = ev.level || 'info';
            const src = (ev.source || '').toLowerCase();
            const timeStr = ev.ts ? ev.ts.slice(11, 19) : '';
            return (
              <div
                key={i}
                data-level={lvl}
                data-source={src}
                className={cn(
                  'log-line whitespace-pre-wrap break-all py-0.5',
                  lvl === 'error' && 'text-[var(--red-11)]',
                  lvl === 'warn' && 'text-[var(--amber-11)]',
                  lvl === 'ok' && 'text-[var(--green-11)]',
                  lvl !== 'error' && lvl !== 'warn' && lvl !== 'ok' && 'text-[var(--gray-12)]',
                )}
              >
                {timeStr && <span className="mr-2 text-[var(--gray-9)]">{timeStr}</span>}
                {ev.source && <span className="mr-2 text-[var(--gray-10)]">[{ev.source}]</span>}
                <span>{ev.text || ev.message || ''}</span>
              </div>
            );
          })
        )}
      </div>
      {scrollPaused && (
        <Button
          variant="primary"
          size="sm"
          onClick={scrollToBottom}
          className="absolute bottom-3 right-3 shadow-[var(--shadow-floating)]"
        >
          <ArrowDown className="h-3.5 w-3.5" />
          回到底部
        </Button>
      )}
    </div>
  );
}
