import * as React from 'react';
import { cn } from '@/lib/utils';

export type ToastTone = 'info' | 'ok' | 'warn' | 'error';

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ToastContextValue {
  toast: (message: string, tone?: ToastTone) => void;
}

const ToastContext = React.createContext<ToastContextValue>({ toast: () => {} });

export function useToast() {
  return React.useContext(ToastContext);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastItem[]>([]);
  const idRef = React.useRef(1);

  const toast = React.useCallback((message: string, tone: ToastTone = 'info') => {
    const id = idRef.current++;
    setItems((prev) => [...prev.slice(-4), { id, message, tone }]);
    window.setTimeout(() => {
      setItems((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div className="fixed bottom-4 right-4 z-[60] flex max-w-sm flex-col gap-2 pointer-events-none">
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              'pointer-events-auto rounded-[8px] border-[0.5px] px-3 py-2 text-[12px] shadow-[var(--shadow-floating)]',
              item.tone === 'ok' && 'border-[var(--green-6)] bg-[var(--green-2)] text-[var(--green-11)]',
              item.tone === 'warn' && 'border-[var(--amber-6)] bg-[var(--amber-2)] text-[var(--amber-11)]',
              item.tone === 'error' && 'border-[var(--red-6)] bg-[var(--red-2)] text-[var(--red-11)]',
              item.tone === 'info' && 'border-[var(--gray-6)] bg-[var(--gray-1)] text-[var(--gray-12)]',
            )}
          >
            {item.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
