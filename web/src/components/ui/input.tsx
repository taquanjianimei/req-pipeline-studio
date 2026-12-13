import * as React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'flex h-8 w-full rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] px-2.5 text-[12px] text-[var(--gray-12)] placeholder:text-[var(--gray-9)] transition-colors duration-[250ms] ease-out hover:border-[var(--gray-7)] focus:border-[var(--gray-12)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      'flex w-full rounded-[4px] border-[0.5px] border-[var(--gray-6)] bg-[var(--gray-1)] px-3 py-2 text-[14px] text-[var(--gray-12)] placeholder:text-[var(--gray-9)] transition-colors duration-[250ms] ease-out hover:border-[var(--gray-7)] focus:border-[var(--gray-12)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Textarea.displayName = 'Textarea';
