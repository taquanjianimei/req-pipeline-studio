import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  return Promise.resolve();
}

export function stageBadgeTone(stage?: string): 'passed' | 'ready' | 'running' | 'error' | 'draft' {
  const s = String(stage || '').toUpperCase();
  if (s === 'PASSED') return 'passed';
  if (s === 'READY' || s === 'PRD_READY' || s === 'IN_PROGRESS') return 'ready';
  if (s.includes('RUN') || s === 'EXECUTING' || s === 'VERIFYING' || s === 'PLANNING') return 'running';
  if (s === 'FAILED' || s === 'BLOCKED' || s === 'ERROR') return 'error';
  return 'draft';
}
