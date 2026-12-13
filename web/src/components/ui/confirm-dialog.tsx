import * as React from 'react';
import { Button } from './button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './dialog';

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface ConfirmContextValue {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const ConfirmContext = React.createContext<ConfirmContextValue>({
  confirm: async () => false,
});

export function useConfirm() {
  return React.useContext(ConfirmContext).confirm;
}

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [opts, setOpts] = React.useState<ConfirmOptions | null>(null);
  const resolverRef = React.useRef<((val: boolean) => void) | null>(null);

  const confirm = React.useCallback((next: ConfirmOptions) => {
    if (resolverRef.current) {
      resolverRef.current(false);
    }
    setOpts(next);
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const close = React.useCallback((result: boolean) => {
    setOpts(null);
    const fn = resolverRef.current;
    resolverRef.current = null;
    if (fn) fn(result);
  }, []);

  return (
    <ConfirmContext.Provider value={{ confirm }}>
      {children}
      <Dialog open={Boolean(opts)} onOpenChange={(open) => !open && close(false)}>
        <DialogContent className="w-[min(400px,calc(100vw-32px))]">
          <DialogHeader>
            <DialogTitle>{opts?.title || '确认操作'}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="m-0 text-[14px] leading-relaxed text-[var(--gray-12)]">
              {opts?.message}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => close(false)}>
              {opts?.cancelText || '取消'}
            </Button>
            <Button variant={opts?.danger ? 'danger' : 'primary'} onClick={() => close(true)}>
              {opts?.confirmText || '确认'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ConfirmContext.Provider>
  );
}
