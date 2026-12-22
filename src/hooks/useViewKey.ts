import { useAuth } from '@/contexts/AuthContext';
import { usePortfolio } from '@/contexts/PortfolioContext';

/**
 * Names the account and portfolio on screen. Forms match sources by name and
 * save into whatever is open, so one opened under another key must not save.
 */
export function useViewKey(): string {
  const { user } = useAuth();
  const { activePortfolioId } = usePortfolio();
  return `${user?.id ?? 'guest'}/${activePortfolioId}`;
}
