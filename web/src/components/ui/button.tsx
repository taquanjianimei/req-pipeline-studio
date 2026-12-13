import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] font-medium transition-colors duration-[250ms] ease-out cursor-pointer disabled:pointer-events-none disabled:opacity-45 select-none shrink-0',
  {
    variants: {
      variant: {
        primary:
          'bg-[var(--gray-12)] text-[var(--gray-1)] border-[0.5px] border-[var(--gray-12)] hover:opacity-88',
        secondary:
          'bg-[var(--gray-2)] text-[var(--gray-12)] border-[0.5px] border-[var(--gray-6)] hover:bg-[var(--gray-3)] hover:border-[var(--gray-7)]',
        ghost:
          'bg-transparent text-[var(--gray-11)] border-[0.5px] border-transparent hover:bg-[var(--gray-3)] hover:text-[var(--gray-12)]',
        danger:
          'bg-[var(--red-3)] text-[var(--red-11)] border-[0.5px] border-[var(--red-6)] hover:bg-[var(--red-9)] hover:text-white hover:border-[var(--red-9)]',
      },
      size: {
        default: 'h-8 px-3 text-[12px]',
        sm: 'h-7 px-2.5 text-[12px]',
        icon: 'h-7 w-7 p-0 text-[12px]',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  ),
);
Button.displayName = 'Button';
