import * as React from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { cn, stageBadgeTone } from '@/lib/utils';
import type { RequirementSummary } from '@/types/studio';

export type StageFilter = 'all' | 'active' | 'passed';

interface SidebarProps {
  collapsed: boolean;
  branch: string;
  requirements: RequirementSummary[];
  filtered: RequirementSummary[];
  activeReqDir: string;
  loading: boolean;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  stageFilter: StageFilter;
  onStageFilterChange: (f: StageFilter) => void;
  onSelectReq: (reqDir: string) => void;
  onNewReq: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

export function Sidebar({
  collapsed,
  branch,
  requirements,
  filtered,
  activeReqDir,
  loading,
  searchQuery,
  onSearchChange,
  stageFilter,
  onStageFilterChange,
  onSelectReq,
  onNewReq,
  searchInputRef,
}: SidebarProps) {
  const total = requirements.length;
  const passedCount = requirements.filter(
    (r) => String(r.stage || '').toUpperCase() === 'PASSED',
  ).length;
  const activeCount = total - passedCount;

  const filters: { key: StageFilter; label: string; count: number }[] = [
    { key: 'all', label: '全部', count: total },
    { key: 'active', label: '进行中', count: activeCount },
    { key: 'passed', label: '已通过', count: passedCount },
  ];

  return (
    <aside
      className={cn(
        'flex shrink-0 flex-col border-r-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] transition-[width] duration-[250ms] ease-out overflow-hidden',
        collapsed ? 'w-0 border-r-0' : 'w-[288px] max-md:w-[236px]',
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-[var(--gray-6)] py-3 pl-4 pr-3">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold text-[var(--gray-12)]">需求列表</div>
          <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--gray-11)]">
            分支：{branch || '-'}
          </div>
        </div>
        <Button variant="primary" size="sm" onClick={onNewReq}>
          新建需求
        </Button>
      </div>

      <div className="flex flex-col gap-2 px-2 pt-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gray-9)]" />
          <Input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索需求 (Ctrl+K)"
            className="h-7 pl-7"
          />
        </div>
        <div
          className="grid grid-cols-3 overflow-hidden rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]"
          role="tablist"
          aria-label="按状态筛选"
        >
          {filters.map((f, idx) => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={stageFilter === f.key}
              onClick={() => onStageFilterChange(f.key)}
              className={cn(
                'flex h-7 items-center justify-center gap-1 text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                idx < 2 && 'border-r-[0.5px] border-[var(--gray-6)]',
                stageFilter === f.key
                  ? 'bg-[var(--gray-3)] font-medium text-[var(--gray-12)]'
                  : 'text-[var(--gray-11)] hover:bg-[var(--gray-2)] hover:text-[var(--gray-12)]',
              )}
            >
              <span>{f.label}</span>
              <span className="tabular-nums text-[var(--gray-10)]">{f.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-1 overflow-y-auto p-2">
        {loading ? (
          <div className="py-8 text-center text-[12px] text-[var(--gray-10)]">加载中...</div>
        ) : filtered.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--gray-10)]">
            {total === 0 ? '暂无需求' : '无匹配需求'}
          </div>
        ) : (
          filtered.map((r) => {
            const isActive = r.req_dir === activeReqDir;
            return (
              <div
                key={r.req_dir}
                data-req={r.req_dir}
                onClick={() => onSelectReq(r.req_dir)}
                className={cn(
                  'cursor-pointer rounded-[8px] border-[0.5px] px-3 py-2.5 transition-colors duration-[250ms] ease-out',
                  isActive
                    ? 'border-[var(--gray-6)] bg-[var(--gray-1)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]'
                    : 'border-transparent bg-transparent hover:bg-[var(--gray-3)]',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={cn(
                      'truncate font-mono text-[12px]',
                      isActive
                        ? 'font-semibold text-[var(--gray-12)]'
                        : 'font-medium text-[var(--gray-12)]',
                    )}
                    title={r.req_dir}
                  >
                    {r.req_dir}
                  </span>
                  <Badge tone={stageBadgeTone(r.stage)}>{r.stage || 'DRAFT'}</Badge>
                </div>
                <div className="mt-1 truncate text-[12px] text-[var(--gray-11)]">
                  {r.title || '（无标题）'}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-[12px] tabular-nums text-[var(--gray-10)]">
                  <span>任务 {r.tasks || '0/0'}</span>
                  <span>尝试 {r.attempts || 0}</span>
                  <span>Tok {Number(r.tokens || 0).toLocaleString()}</span>
                  {(r.scope_warn || 0) > 0 && <Badge tone="error">越界 {r.scope_warn}</Badge>}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="flex items-center border-t-[0.5px] border-[var(--gray-6)] px-4 py-2.5 text-[12px] text-[var(--gray-11)]">
        <code className="rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-3)] px-1.5 py-0.5 text-[12px] text-[var(--gray-12)]">
          .workflow/reqs/
        </code>
      </div>
    </aside>
  );
}
