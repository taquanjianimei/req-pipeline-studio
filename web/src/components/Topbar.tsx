import { Moon, PanelLeft, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import type { HealthInfo, WorkspaceItem } from '@/types/studio';

interface TopbarProps {
  workspaces: WorkspaceItem[];
  activeWorkspace: string;
  onSelectWorkspace: (ws: string) => void;
  onAddWorkspace: () => void;
  onRefreshAll: () => void;
  health: HealthInfo | null;
  onOpenProviders: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}

function workspaceLabel(p: unknown): string {
  const s = typeof p === 'string' ? p : String(p ?? '');
  const parts = s.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || s || '-';
}

export function Topbar({
  workspaces,
  activeWorkspace,
  onSelectWorkspace,
  onAddWorkspace,
  onRefreshAll,
  health,
  onOpenProviders,
  theme,
  onToggleTheme,
  sidebarCollapsed,
  onToggleSidebar,
}: TopbarProps) {
  const agyOk = Boolean(health?.agy?.available ?? health?.agy?.ok);
  const dshOk = Boolean(health?.dsh?.available ?? health?.dsh?.ok ?? health?.dshPath);

  return (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-4">
      <div className="flex shrink-0 items-center gap-2">
        <Tooltip content={sidebarCollapsed ? '展开侧边栏 ([)' : '收起侧边栏 ([)'}>
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggleSidebar}
            aria-label="切换侧边栏"
            aria-pressed={sidebarCollapsed}
          >
            <PanelLeft className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-9)]" />
        <span className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--gray-12)]">
          Req Pipeline Studio
        </span>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-2 max-w-[560px]">
        <span className="shrink-0 text-[12px] text-[var(--gray-11)]">工作区</span>
        <Select value={activeWorkspace || undefined} onValueChange={onSelectWorkspace}>
          <SelectTrigger className="w-[248px] max-w-full bg-[var(--gray-1)] font-mono">
            <SelectValue placeholder="选择本地代码仓库" />
          </SelectTrigger>
          <SelectContent>
            {workspaces.map((ws) => (
              <SelectItem key={ws.path} value={ws.path} className="font-mono">
                {workspaceLabel(ws.path)}
                {ws.exists === false ? ' (不存在)' : ''}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="ghost" size="sm" onClick={onAddWorkspace}>
          添加仓库
        </Button>
        <Button variant="ghost" size="sm" onClick={onRefreshAll}>
          刷新
        </Button>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <div className="flex items-center gap-1.5">
          {!health ? (
            <Badge tone="draft" className="h-[26px] px-2">
              检测中...
            </Badge>
          ) : (
            <>
              <Tooltip
                content={
                  health.agy?.binPath ||
                  health.agy?.executable ||
                  health.agy?.error ||
                  'Antigravity CLI'
                }
              >
                <Badge tone={agyOk ? 'passed' : 'error'} className="h-[26px] px-2">
                  agy {agyOk ? '正常' : '不可用'}
                </Badge>
              </Tooltip>
              <Tooltip
                content={
                  health.dsh?.binPath ||
                  health.dshPath ||
                  health.dsh?.error ||
                  'DeepSeek Harness CLI'
                }
              >
                <Badge tone={dshOk ? 'passed' : 'error'} className="h-[26px] px-2">
                  dsh {dshOk ? '正常' : '不可用'}
                </Badge>
              </Tooltip>
            </>
          )}
        </div>
        <span className="mx-0.5 h-[18px] w-[0.5px] bg-[var(--gray-6)]" aria-hidden="true" />
        <Button variant="ghost" size="sm" onClick={onOpenProviders}>
          适配器
        </Button>
        <Tooltip content={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}>
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggleTheme}
            aria-pressed={theme === 'dark'}
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            {theme === 'dark' ? '浅色' : '深色'}
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}
