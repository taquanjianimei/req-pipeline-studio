import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-[4px] border-[0.5px] px-1.5 py-0.5 text-[12px] font-medium leading-4 whitespace-nowrap tabular-nums',
  {
    variants: {
      tone: {
        draft: 'bg-[var(--gray-3)] text-[var(--gray-11)] border-[var(--gray-6)]',
        ready: 'bg-[var(--blue-3)] text-[var(--blue-11)] border-[var(--blue-6)]',
        running: 'bg-[var(--amber-3)] text-[var(--amber-11)] border-[var(--amber-6)]',
        passed: 'bg-[var(--green-3)] text-[var(--green-11)] border-[var(--green-6)]',
        error: 'bg-[var(--red-3)] text-[var(--red-11)] border-[var(--red-6)]',
        purple: 'bg-[var(--purple-3)] text-[var(--purple-11)] border-[var(--purple-6)]',
        cyan: 'bg-[var(--cyan-3)] text-[var(--cyan-11)] border-[var(--cyan-6)]',
      },
    },
    defaultVariants: {
      tone: 'draft',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}
