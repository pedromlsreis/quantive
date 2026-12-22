import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { toast } = vi.hoisted(() => ({ toast: { info: vi.fn(), error: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/contexts/PortfolioContext', () => ({ usePortfolio: vi.fn(), READ_ONLY_MESSAGES: {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('@/contexts/KeySessionContext', () => ({ useKeySession: () => ({ hasRecovery: true }) }));
vi.mock('@/contexts/AuthModalContext', () => ({ useAuthModalActions: () => ({ openAuth: vi.fn() }) }));
vi.mock('@/hooks/useUserRole', () => ({ useUserRole: () => ({ isAdmin: false }) }));
vi.mock('@/integrations/supabase/client', () => {
  const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: null }) };
  return { supabase: { from: () => chain } };
});
vi.mock('@/routes/appRoutes', () => ({ intentPrefetch: () => ({}), prefetchAppRoute: vi.fn() }));
// The shell decides only when it's open; what it saves is tested on its own.
vi.mock('@/components/dashboard/AddMeasurementModal', () => ({
  AddMeasurementModal: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="Add entry" /> : null),
}));
vi.mock('@/components/dashboard/FeedbackDialog', () => ({ FeedbackDialog: () => null }));
vi.mock('@/components/auth/EmailConfirmationBanner', () => ({ EmailConfirmationBanner: () => null }));
vi.mock('@/components/layout/MobileTabBar', () => ({ MobileTabBar: () => null }));
vi.mock('@/components/layout/Topbar', () => ({ Topbar: () => null }));
vi.mock('@/components/layout/PortfolioSwitcher', () => ({ PortfolioSwitcher: () => null }));

import { useAuth } from '@/contexts/AuthContext';
import { usePortfolio } from '@/contexts/PortfolioContext';
import { openComposer } from '@/lib/appEvents';
import { AppShell } from '../AppShell';

function show(userId: string | null, activePortfolioId: string) {
  // A new user object each time, as every auth event brings.
  vi.mocked(useAuth).mockReturnValue({ user: userId && { id: userId } } as unknown as ReturnType<typeof useAuth>);
  vi.mocked(usePortfolio).mockReturnValue({ activePortfolioId, readOnlyReason: null } as unknown as ReturnType<typeof usePortfolio>);
}
const shell = () => <MemoryRouter><AppShell>page</AppShell></MemoryRouter>;
const composer = () => screen.queryByRole('dialog', { name: 'Add entry' });

beforeEach(() => { vi.clearAllMocks(); });

describe('The entry form', () => {
  // Value: protects=figures typed for one portfolio are never saved into another, or into the next account's;
  // fails_when=the form stays open when the portfolio or account under it changes, matching its rows by source name;
  // why_new=the composer's own tests have one portfolio; seam=none; no_claim=what makes the portfolio change (contexts and composer mocked; component only)
  it.each([
    ['another portfolio opens', 'u1', 'p1'],
    ['another account signs in', 'u2', 'personal'],
    ['the account signs out', null, 'personal'],
  ])('closes and says so when %s', (_what, nextUser, nextPortfolio) => {
    show('u1', 'personal');
    const { rerender } = render(shell());
    act(() => openComposer());
    expect(composer()).toBeInTheDocument();

    show(nextUser, nextPortfolio);
    rerender(shell());
    expect(composer()).toBeNull();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/nothing was saved/i));

    // Going back doesn't bring it up again.
    show('u1', 'personal');
    rerender(shell());
    expect(composer()).toBeNull();
  });

  it('stays open while its own portfolio reloads', () => {
    show('u1', 'personal');
    const { rerender } = render(shell());
    act(() => openComposer());
    show('u1', 'personal');
    rerender(shell());
    expect(composer()).toBeInTheDocument();
    expect(toast.info).not.toHaveBeenCalled();
  });
});
