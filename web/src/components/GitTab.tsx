import * as React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import type { DiffAnnotation, DiffFile, ReqDetail, TaskItem } from '@/types/studio';

interface GitTabProps {
  git: ReqDetail['git'];
  logs: NonNullable<ReqDetail['logs']>;
  tasks: TaskItem[];
  diffFiles: DiffFile[];
  diffMeta: string;
  diffLoading: boolean;
  annotations: DiffAnnotation[];
  activeLogFile: string;
  activeLogContent: string;
  onRefreshGit: () => void;
  onRefreshDiff: () => void;
  onAddAnnotation: (ann: Omit<DiffAnnotation, 'id'>) => void;
  onRemoveAnnotation: (id: string) => void;
  onClearAnnotations: () => void;
  onCopyAnnotations: () => void;
  onSendAnnotations: (taskId: string) => void;
  onSelectLogFile: (relPath: string) => void;
  onCopyLogContent: () => void;
}

export function GitTab({
  git,
  logs,
  tasks,
  diffFiles,
  diffMeta,
  diffLoading,
  annotations,
  activeLogFile,
  activeLogContent,
  onRefreshGit,
  onRefreshDiff,
  onAddAnnotation,
  onRemoveAnnotation,
  onClearAnnotations,
  onCopyAnnotations,
  onSendAnnotations,
  onSelectLogFile,
  onCopyLogContent,
}: GitTabProps) {
  const [collapsedFiles, setCollapsedFiles] = React.useState<Record<number, boolean>>({});
  const [activeJumpIdx, setActiveJumpIdx] = React.useState<number | null>(null);
  const [composerTarget, setComposerTarget] = React.useState<{
    file: string;
    line: number;
    snippet: string;
  } | null>(null);
  const [composerText, setComposerText] = React.useState('');
  const [reworkTaskId, setReworkTaskId] = React.useState<string>('');
  const [logFullscreen, setLogFullscreen] = React.useState(false);
  const [logWrap, setLogWrap] = React.useState(false);

  React.useEffect(() => {
    if (!logFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLogFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [logFullscreen]);

  React.useEffect(() => {
    if (!reworkTaskId && tasks.length > 0) {
      setReworkTaskId(tasks[0].id);
    }
  }, [tasks, reworkTaskId]);

  const toggleFile = (idx: number) => {
    setCollapsedFiles((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  const jumpToFile = (idx: number) => {
    setCollapsedFiles((prev) => ({ ...prev, [idx]: false }));
    setActiveJumpIdx(idx);
    const el = document.querySelector(`[data-diff-file-idx="${idx}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const submitComposer = () => {
    if (!composerTarget || !composerText.trim()) return;
    onAddAnnotation({
      file: composerTarget.file,
      line: composerTarget.line,
      snippet: composerTarget.snippet,
      comment: composerText.trim(),
    });
    setComposerTarget(null);
    setComposerText('');
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]">
        <div className="flex items-center justify-between border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2">
          <span className="text-[14px] font-semibold text-[var(--gray-12)]">Git 状态</span>
          <Button variant="ghost" size="sm" onClick={onRefreshGit}>
            刷新
          </Button>
        </div>
        <div className="grid grid-cols-2 max-lg:grid-cols-1">
          <div className="border-r-[0.5px] border-[var(--gray-6)] max-lg:border-b-[0.5px] max-lg:border-r-0">
            <div className="border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-1.5 text-[12px] font-medium text-[var(--gray-11)]">
              工作区变更
            </div>
            <div className="max-h-[180px] overflow-y-auto p-3 font-mono text-[12px] text-[var(--gray-11)]">
              {!git?.statusLines?.length ? (
                <div className="text-[var(--gray-10)]">工作区干净</div>
              ) : (
                git.statusLines.map((line, i) => (
                  <div key={i} className="truncate py-0.5">
                    {line}
                  </div>
                ))
              )}
            </div>
          </div>

          <div>
            <div className="border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-1.5 text-[12px] font-medium text-[var(--gray-11)]">
              Diff 统计
            </div>
            <pre className="m-0 max-h-[180px] overflow-y-auto p-3 font-mono text-[12px] text-[var(--gray-11)]">
              {git?.diffStat?.trim() || '暂无未提交变更统计'}
            </pre>
          </div>
        </div>
      </div>

      {/* Unified Diff Review */}
      <div className="overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]">
        <div className="flex items-center justify-between border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold text-[var(--gray-12)]">Diff 审查</span>
            <span className="font-mono text-[12px] text-[var(--gray-10)]">{diffMeta}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={onRefreshDiff} disabled={diffLoading}>
            {diffLoading ? '加载中' : '加载 Diff'}
          </Button>
        </div>

        {annotations.length > 0 && (
          <div className="border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone="ready">{annotations.length} 条批注</Badge>
              <div className="flex flex-wrap items-center gap-2">
                {tasks.length > 0 && (
                  <Select value={reworkTaskId} onValueChange={setReworkTaskId}>
                    <SelectTrigger size="sm" className="w-[180px]">
                      <SelectValue placeholder="选择返工子任务" />
                    </SelectTrigger>
                    <SelectContent>
                      {tasks.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.id} {t.title || ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!reworkTaskId}
                  onClick={() => onSendAnnotations(reworkTaskId)}
                >
                  发送返工
                </Button>
                <Button variant="ghost" size="sm" onClick={onCopyAnnotations}>
                  复制批注
                </Button>
                <Button variant="ghost" size="sm" onClick={onClearAnnotations}>
                  清空
                </Button>
              </div>
            </div>
            <div className="mt-2 flex flex-col gap-1">
              {annotations.map((a) => (
                <div
                  key={a.id}
                  className="flex items-center justify-between gap-2 rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] px-2.5 py-1 text-[12px]"
                >
                  <div className="min-w-0 flex-1 truncate">
                    <span className="mr-2 font-mono text-[var(--gray-10)]">
                      {a.file}:{a.line}
                    </span>
                    <span className="text-[var(--gray-12)]">{a.comment}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRemoveAnnotation(a.id)}
                    className="text-[var(--gray-10)] hover:text-[var(--red-11)] cursor-pointer"
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {diffFiles.length >= 2 && (
          <div className="flex max-h-[92px] flex-wrap gap-1 overflow-y-auto border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2">
            {diffFiles.map((f, idx) => {
              const base = f.file.split(/[\\/]/).pop() || f.file;
              return (
                <button
                  key={f.file}
                  type="button"
                  title={f.file}
                  onClick={() => jumpToFile(idx)}
                  className={cn(
                    'inline-flex max-w-[240px] items-center gap-1.5 rounded-[4px] border-[0.5px] px-2 py-0.5 font-mono text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                    activeJumpIdx === idx
                      ? 'border-[var(--gray-8)] bg-[var(--gray-3)] text-[var(--gray-12)]'
                      : 'border-[var(--gray-6)] bg-[var(--gray-1)] text-[var(--gray-11)] hover:bg-[var(--gray-3)] hover:text-[var(--gray-12)]',
                  )}
                >
                  <span className="truncate">{base}</span>
                  <span className="tabular-nums text-[var(--green-11)]">+{f.additions}</span>
                  <span className="tabular-nums text-[var(--red-11)]">-{f.deletions}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="max-h-[480px] overflow-auto bg-[var(--gray-1)] p-3 font-mono text-[12px]">
          {diffFiles.length === 0 ? (
            <div className="py-8 text-center font-sans text-[12px] text-[var(--gray-10)]">
              暂无 Diff
            </div>
          ) : (
            diffFiles.map((f, idx) => {
              const isCollapsed = Boolean(collapsedFiles[idx]);
              return (
                <div
                  key={f.file}
                  data-diff-file-idx={idx}
                  className="mb-3 rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] last:mb-0"
                >
                  <div
                    onClick={() => toggleFile(idx)}
                    className={cn(
                      'sticky top-0 z-[2] flex cursor-pointer select-none items-center justify-between gap-2 bg-[var(--gray-2)] px-3 py-1.5 font-semibold text-[var(--gray-12)] hover:bg-[var(--gray-3)]',
                      isCollapsed
                        ? 'rounded-[4px]'
                        : 'rounded-t-[4px] border-b-[0.5px] border-[var(--gray-6)]',
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5" title={f.file}>
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--gray-10)]" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--gray-10)]" />
                      )}
                      <span className="truncate">{f.file}</span>
                    </span>
                    <span className="shrink-0 tabular-nums">
                      <span className="text-[var(--green-11)]">+{f.additions}</span>
                      <span className="ml-2 text-[var(--red-11)]">-{f.deletions}</span>
                    </span>
                  </div>

                  {!isCollapsed &&
                    f.hunks.map((hunk, hIdx) => (
                      <div key={hIdx}>
                        <div className="border-b-[0.5px] border-[var(--gray-6)] bg-[var(--blue-3)] px-3 py-1 text-[var(--blue-11)]">
                          {hunk.header}
                        </div>
                        {hunk.lines.map((ln, lIdx) => {
                          const lineNo = ln.newLine ?? ln.oldLine ?? 0;
                          const isComposerOpen =
                            composerTarget?.file === f.file && composerTarget?.line === lineNo;
                          return (
                            <React.Fragment key={lIdx}>
                              <div
                                onClick={() => {
                                  if (isComposerOpen) {
                                    setComposerTarget(null);
                                  } else {
                                    setComposerTarget({
                                      file: f.file,
                                      line: lineNo,
                                      snippet: ln.content,
                                    });
                                    setComposerText('');
                                  }
                                }}
                                className={cn(
                                  'diff-line-row relative flex cursor-pointer whitespace-pre-wrap break-all leading-relaxed',
                                  ln.type === 'add' && 'bg-[var(--green-2)] text-[var(--green-11)]',
                                  ln.type === 'del' && 'bg-[var(--red-2)] text-[var(--red-11)]',
                                  ln.type === 'ctx' && 'text-[var(--gray-12)] hover:bg-[var(--gray-2)]',
                                )}
                              >
                                <span className="w-10 shrink-0 select-none px-1.5 text-right tabular-nums text-[var(--gray-9)]">
                                  {ln.oldLine ?? ''}
                                </span>
                                <span className="w-10 shrink-0 select-none px-1.5 text-right tabular-nums text-[var(--gray-9)]">
                                  {ln.newLine ?? ''}
                                </span>
                                <span className="w-5 shrink-0 select-none text-center">
                                  {ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}
                                </span>
                                <span className="flex-1 pr-14">{ln.content}</span>
                              </div>
                              {isComposerOpen && (
                                <div className="flex items-center gap-2 border-y-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2 font-sans">
                                  <span className="shrink-0 font-mono text-[12px] text-[var(--gray-11)]">
                                    {f.file}:{lineNo}
                                  </span>
                                  <Input
                                    autoFocus
                                    value={composerText}
                                    onChange={(e) => setComposerText(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        submitComposer();
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        setComposerTarget(null);
                                      }
                                    }}
                                    placeholder="输入审查批注，Enter 提交 / Esc 取消"
                                    className="h-7 flex-1"
                                  />
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setComposerTarget(null)}
                                  >
                                    取消
                                  </Button>
                                  <Button variant="primary" size="sm" onClick={submitComposer}>
                                    添加
                                  </Button>
                                </div>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </div>
                    ))}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* History Log Browser */}
      {logFullscreen && (
        <div
          className="fixed inset-0 z-30 bg-[var(--backdrop)]"
          onClick={() => setLogFullscreen(false)}
          aria-hidden="true"
        />
      )}
      <div
        className={cn(
          'flex flex-col overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]',
          logFullscreen && 'fixed inset-4 z-40 shadow-[var(--shadow-floating)]',
        )}
      >
        <div className="flex shrink-0 items-center justify-between border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[14px] font-semibold text-[var(--gray-12)]">历史日志</span>
            {activeLogFile && (
              <span className="truncate font-mono text-[12px] text-[var(--gray-11)]">
                {activeLogFile}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant={logWrap ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => setLogWrap((v) => !v)}
            >
              {logWrap ? '取消换行' : '自动换行'}
            </Button>
            <Button variant="ghost" size="sm" onClick={onCopyLogContent} disabled={!activeLogContent}>
              复制
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setLogFullscreen((v) => !v)}>
              {logFullscreen ? '退出全屏' : '全屏'}
            </Button>
          </div>
        </div>
        <div
          className={cn(
            'grid min-h-0 flex-1 grid-cols-[240px_1fr] overflow-hidden max-lg:grid-cols-1',
            !logFullscreen && 'h-[340px]',
          )}
        >
          <div className="min-h-0 overflow-y-auto border-r-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] p-1.5 max-lg:max-h-[160px] max-lg:border-b-[0.5px] max-lg:border-r-0">
            {logs.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-[var(--gray-10)]">暂无日志</div>
            ) : (
              logs.map((l) => (
                <button
                  key={l.relPath}
                  type="button"
                  onClick={() => onSelectLogFile(l.relPath)}
                  className={cn(
                    'block w-full truncate rounded-[4px] px-2.5 py-1.5 text-left font-mono text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                    activeLogFile === l.relPath
                      ? 'bg-[var(--gray-3)] font-medium text-[var(--gray-12)]'
                      : 'text-[var(--gray-11)] hover:bg-[var(--gray-3)] hover:text-[var(--gray-12)]',
                  )}
                >
                  {l.name}
                </button>
              ))
            )}
          </div>
          <pre
            className={cn(
              'm-0 min-h-0 min-w-0 overflow-auto bg-[var(--gray-1)] p-3.5 font-mono text-[12px] leading-relaxed text-[var(--gray-12)]',
              logWrap && 'whitespace-pre-wrap break-all',
            )}
          >
            {activeLogContent || '选择左侧日志文件查看内容'}
          </pre>
        </div>
      </div>
    </div>
  );
}
