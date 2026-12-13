import * as React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface DocFile {
  name: string;
  relPath: string;
  exists?: boolean;
}

type DocViewMode = 'preview' | 'edit' | 'split';

interface DocsTabProps {
  files: DocFile[];
  activeFile: string;
  content: string;
  dirty: boolean;
  saving: boolean;
  generatingSummary: boolean;
  onSelectFile: (relPath: string) => void;
  onChangeContent: (val: string) => void;
  onSave: () => void;
  onCopy: () => void;
  onReload: () => void;
  onGenerateSummary: () => void;
}

export function DocsTab({
  files,
  activeFile,
  content,
  dirty,
  saving,
  generatingSummary,
  onSelectFile,
  onChangeContent,
  onSave,
  onCopy,
  onReload,
  onGenerateSummary,
}: DocsTabProps) {
  const isMarkdown = /\.md$/i.test(activeFile || '');
  const [viewMode, setViewMode] = React.useState<DocViewMode>('preview');

  React.useEffect(() => {
    if (!activeFile) return;
    if (!/\.md$/i.test(activeFile)) {
      setViewMode('edit');
    }
  }, [activeFile]);

  const effectiveMode: DocViewMode = isMarkdown ? viewMode : 'edit';

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSave();
    }
  };

  return (
    <div className="grid min-h-[560px] grid-cols-[240px_1fr] overflow-hidden rounded-[8px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] max-lg:grid-cols-1">
      <div className="flex flex-col border-r-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] max-lg:border-b-[0.5px] max-lg:border-r-0">
        <div className="flex items-center justify-between border-b-[0.5px] border-[var(--gray-6)] px-3 py-2">
          <span className="text-[12px] font-semibold text-[var(--gray-12)]">需求文档</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={onGenerateSummary}
            disabled={generatingSummary}
          >
            {generatingSummary ? '生成中' : '生成总结'}
          </Button>
        </div>
        <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
          {files.length === 0 ? (
            <div className="py-6 text-center text-[12px] text-[var(--gray-10)]">暂无文档</div>
          ) : (
            files.map((f) => {
              const active = f.relPath === activeFile;
              return (
                <button
                  key={f.relPath}
                  type="button"
                  onClick={() => onSelectFile(f.relPath)}
                  className={cn(
                    'flex items-center justify-between gap-2 rounded-[4px] px-2.5 py-1.5 text-left font-mono text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                    active
                      ? 'bg-[var(--gray-3)] font-medium text-[var(--gray-12)]'
                      : 'text-[var(--gray-11)] hover:bg-[var(--gray-3)] hover:text-[var(--gray-12)]',
                    f.exists === false && 'opacity-55',
                  )}
                >
                  <span className="truncate">{f.name}</span>
                  {f.exists === false && (
                    <span className="shrink-0 font-sans text-[12px] text-[var(--gray-9)]">未建</span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>

      <div className="flex min-w-0 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-[var(--gray-6)] bg-[var(--gray-2)] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-[12px] font-medium text-[var(--gray-12)]">
              {activeFile || '请选择左侧文档'}
            </span>
            {dirty && <Badge tone="running">未保存</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {isMarkdown && activeFile && (
              <div
                className="inline-flex overflow-hidden rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)]"
                role="tablist"
                aria-label="文档视图模式"
              >
                {(
                  [
                    { k: 'preview', l: '预览' },
                    { k: 'edit', l: '编辑' },
                    { k: 'split', l: '分栏' },
                  ] as const
                ).map((m, idx) => (
                  <button
                    key={m.k}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === m.k}
                    onClick={() => setViewMode(m.k)}
                    className={cn(
                      'h-7 px-2.5 text-[12px] transition-colors duration-[250ms] ease-out cursor-pointer',
                      idx < 2 && 'border-r-[0.5px] border-[var(--gray-6)]',
                      viewMode === m.k
                        ? 'bg-[var(--gray-3)] font-medium text-[var(--gray-12)]'
                        : 'text-[var(--gray-11)] hover:text-[var(--gray-12)]',
                    )}
                  >
                    {m.l}
                  </button>
                ))}
              </div>
            )}
            <Button variant="ghost" size="sm" onClick={onCopy} disabled={!activeFile}>
              复制
            </Button>
            <Button variant="ghost" size="sm" onClick={onReload} disabled={!activeFile}>
              重载
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={onSave}
              disabled={!activeFile || saving || !dirty}
            >
              {saving ? '保存中' : '保存'}
            </Button>
          </div>
        </div>

        {!activeFile ? (
          <div className="flex flex-1 items-center justify-center p-8 text-[12px] text-[var(--gray-10)]">
            选择左侧文档查看或编辑
          </div>
        ) : effectiveMode === 'preview' ? (
          <div className="min-h-[510px] max-h-[68vh] flex-1 overflow-y-auto bg-[var(--gray-1)] px-6 py-5">
            {content.trim() ? (
              <article className="md-preview">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
              </article>
            ) : (
              <div className="flex flex-col items-start gap-2 py-6 text-[12px] text-[var(--gray-10)]">
                <span>当前文档为空</span>
                <Button variant="secondary" size="sm" onClick={() => setViewMode('edit')}>
                  切换到编辑模式
                </Button>
              </div>
            )}
          </div>
        ) : effectiveMode === 'split' ? (
          <div className="grid min-h-[510px] max-h-[68vh] flex-1 grid-cols-2 max-xl:grid-cols-1">
            <Textarea
              value={content}
              onChange={(e) => onChangeContent(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="输入 Markdown 内容，Ctrl+S 保存"
              className="h-full min-h-[510px] resize-none rounded-none border-0 border-r-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] p-4 font-mono text-[12px] leading-relaxed focus:border-[var(--gray-6)] max-xl:border-b-[0.5px] max-xl:border-r-0"
            />
            <div className="h-full overflow-y-auto bg-[var(--gray-1)] px-5 py-4">
              {content.trim() ? (
                <article className="md-preview">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
                </article>
              ) : (
                <div className="py-4 text-[12px] text-[var(--gray-10)]">实时预览</div>
              )}
            </div>
          </div>
        ) : (
          <Textarea
            value={content}
            onChange={(e) => onChangeContent(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="选择左侧 Markdown 文档查看或编辑，Ctrl+S 保存"
            className="min-h-[510px] flex-1 resize-none rounded-none border-0 bg-[var(--gray-1)] p-4 font-mono text-[12px] leading-relaxed focus:border-0"
          />
        )}
      </div>
    </div>
  );
}
