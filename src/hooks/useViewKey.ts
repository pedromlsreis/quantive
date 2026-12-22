import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/contexts/AuthContext';
import { usePortfolio } from '@/contexts/PortfolioContext';

/** Names the account and portfolio on screen. */
export function useViewKey(): string {
  const { user } = useAuth();
  const { activePortfolioId } = usePortfolio();
  return `${user?.id ?? 'guest'}/${activePortfolioId}`;
}

/**
 * State for a form or editor: what it is open on, or null while closed. Forms
 * match sources by name and save into whatever portfolio is open, so it closes,
 * with a toast, when the account or portfolio under it changes.
 */
export function useOpenInView<T>(what: string): [T | null, (value: T | null) => void] {
  const view = useViewKey();
  const [open, setOpen] = useState<{ value: T; view: string } | null>(null);
  useEffect(() => {
    if (open === null || open.view === view) return;
    setOpen(null);
    toast.info(`The ${what} closed because another portfolio or account was opened. Nothing was saved.`);
  }, [open, view, what]);
  const set = useCallback((value: T | null) => setOpen(value === null ? null : { value, view }), [view]);
  return [open?.view === view ? open.value : null, set];
}
