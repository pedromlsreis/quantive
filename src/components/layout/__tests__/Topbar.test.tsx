import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';

const { route } = vi.hoisted(() => ({ route: { pathname: '/dashboard' } }));
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => route,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(),
}));

vi.mock('@/contexts/PortfolioContext', () => ({
  usePortfolio: vi.fn(),
}));

vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferences: vi.fn(),
}));

vi.mock('@/hooks/useUserRole', () => ({
  useUserRole: () => ({ isAdmin: false }),
}));

vi.mock('@/components/dashboard/SyncIndicator', () => ({
  SyncIndicator: () => <div data-testid="sync-indicator" />,
}));

vi.mock('@/components/layout/Brand', () => ({
  Monogram: () => <span data-testid="monogram" />,
}));

vi.mock('@/components/layout/GlobalSearch', () => ({
  GlobalSearch: () => <div data-testid="global-search" />,
}));

// Tested on its own in PortfolioSwitcher.test.tsx.
vi.mock('@/components/layout/PortfolioSwitcher', () => ({
  PortfolioSwitcher: () => null,
}));

import { useAuth } from '@/contexts/AuthContext';
import { usePortfolio, type ReadOnlyReason } from '@/contexts/PortfolioContext';
import { usePreferences } from '@/contexts/PreferencesContext';
import { Topbar } from '../Topbar';

type AuthShape = { user: { id: string } | null };
type PortfolioShape = { data: object | null; isMockData: boolean; leaveDemo: ReturnType<typeof vi.fn>; readOnlyReason: ReadOnlyReason | null };
type PrefsShape = { privacyMode: boolean; setPrivacyMode: ReturnType<typeof vi.fn> };

function setup({
  user = null,
  isMockData = false,
  privacyMode = false,
  data = { facts: [{}], refSources: [] },
  readOnlyReason = null,
}: { user?: AuthShape['user']; isMockData?: boolean; privacyMode?: boolean; data?: object | null; readOnlyReason?: ReadOnlyReason | null } = {}) {
  const setPrivacyMode = vi.fn();
  const leaveDemo = vi.fn();
  vi.mocked(useAuth).mockReturnValue({ user } as unknown as ReturnType<typeof useAuth>);
  vi.mocked(usePortfolio).mockReturnValue({ data, isMockData, leaveDemo, readOnlyReason } as PortfolioShape as unknown as ReturnType<typeof usePortfolio>);
  vi.mocked(usePreferences).mockReturnValue({ privacyMode, setPrivacyMode } as PrefsShape as unknown as ReturnType<typeof usePreferences>);

  const onAdd = vi.fn();
  const onSignIn = vi.fn();
  const onSignUp = vi.fn();
  const onFeedback = vi.fn();
  render(
    <Topbar
      onAdd={onAdd}
      onSignIn={onSignIn}
      onSignUp={onSignUp}
      onFeedback={onFeedback}
    />,
  );
  return { setPrivacyMode, leaveDemo, onAdd, onSignIn, onSignUp, onFeedback };
}

beforeEach(() => {
  vi.clearAllMocks();
  route.pathname = '/dashboard';
});

describe('Topbar — privacy toggle', () => {
  it('renders the toggle with the "hide" affordance when privacy mode is off', () => {
    setup({ privacyMode: false });
    const btn = screen.getByRole('button', { name: /hide monetary values/i });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
  });

  it('renders the toggle with the "show" affordance when privacy mode is on', () => {
    setup({ privacyMode: true });
    const btn = screen.getByRole('button', { name: /show monetary values/i });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
  });

  it('calls setPrivacyMode with the inverse of the current state on click', () => {
    const { setPrivacyMode } = setup({ privacyMode: false });
    fireEvent.click(screen.getByRole('button', { name: /hide monetary values/i }));
    expect(setPrivacyMode).toHaveBeenCalledWith(true);
  });

  it('toggles the other direction when privacy mode is already on', () => {
    const { setPrivacyMode } = setup({ privacyMode: true });
    fireEvent.click(screen.getByRole('button', { name: /show monetary values/i }));
    expect(setPrivacyMode).toHaveBeenCalledWith(false);
  });
});

describe('Topbar — right-aligned action cluster', () => {
  it('wraps sync, privacy, sign-in, and add inside .q-topbar-actions when signed out', () => {
    setup({ user: null });
    const actions = document.querySelector('.q-topbar-actions');
    expect(actions).not.toBeNull();
    expect(actions?.querySelector('[data-testid="sync-indicator"]')).not.toBeNull();
    expect(actions?.querySelector('[aria-label="Sign in"]')).not.toBeNull();
    expect(actions?.querySelector('.q-topbar-add')).not.toBeNull();
    expect(
      actions?.querySelector('[aria-label="Hide monetary values"], [aria-label="Show monetary values"]'),
    ).not.toBeNull();
  });

  it('omits the sign-in button when a user is present', () => {
    setup({ user: { id: 'u1' } });
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    const actions = document.querySelector('.q-topbar-actions');
    expect(actions?.querySelector('.q-topbar-add')).not.toBeNull();
  });

  it('swaps the add button to a sign-up CTA when viewing mock data', () => {
    const { onAdd, onSignIn, onSignUp } = setup({ user: null, isMockData: true });
    const cta = screen.getByRole('button', { name: /sign up to track yours/i });
    fireEvent.click(cta);
    expect(onSignUp).toHaveBeenCalledTimes(1);
    expect(onSignIn).not.toHaveBeenCalled();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('offers a signed-in user their own numbers instead of sign-up while on the demo', () => {
    const { onAdd, onSignUp, leaveDemo } = setup({ user: { id: 'u1' }, isMockData: true });
    fireEvent.click(screen.getByRole('button', { name: /use my own numbers/i }));
    expect(leaveDemo).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onSignUp).not.toHaveBeenCalled();
  });

  it('leaves the first entry to the empty state: no topbar primary without data', () => {
    setup({ data: null });
    expect(document.querySelector('.q-topbar-add')).toBeNull();
  });

  // Value: protects=one primary action per screen when only a goal is stored and each page shows its first-entry state;
  // fails_when=the Topbar shows Add entry for any stored content, beside the page's own Add your first entry;
  // why_new=the test above has nothing stored at all; seam=none; no_claim=the pages' own states (noEntries.test.tsx; component only)
  it('leaves the first entry to the empty state when only a goal is stored', () => {
    setup({ data: { facts: [], refSources: [], goals: [{}] } });
    expect(document.querySelector('.q-topbar-add')).toBeNull();
  });

  // Value: protects=one primary action per screen while a portfolio has goals or sources but no entries;
  // fails_when=Add entry sits beside a page's own Add your first entry, or a page without that button has no way to add one;
  // why_new=the tests above have entries or nothing at all; seam=none; no_claim=the pages' own states (SourcesPage.test.tsx, noEntries.test.tsx; component only)
  it.each([
    ['/dashboard', false], ['/performance', false], ['/allocations', false], ['/forecast', false],
    ['/sources', true], ['/goals', true], ['/settings', true],
  ])('without entries, on %s, offers one: %s', (pathname, offered) => {
    route.pathname = pathname;
    setup({ data: { facts: [], refSources: [{}], goals: [{}] } });
    expect(document.querySelectorAll('.q-topbar-add')).toHaveLength(offered ? 1 : 0);
  });

  it('leaves the first entry to Sources while it has none to list', () => {
    route.pathname = '/sources';
    setup({ data: { facts: [], refSources: [], goals: [{}] } });
    expect(document.querySelector('.q-topbar-add')).toBeNull();
  });

  // Value: protects=the Topbar shows no Add entry button in All portfolios, which has no portfolio to add an entry to;
  // fails_when=the readOnlyReason check is dropped and Add entry comes back, opening only a refusal toast;
  // why_new=Topbar.test.tsx had no readOnlyReason case; seam=none; no_claim=AppShell's openAdd refusal (PortfolioContext mocked; component only)
  it('has no Add entry in All portfolios, which has no portfolio to add one to', () => {
    setup({ user: { id: 'u1' }, readOnlyReason: 'all_portfolios' });
    expect(document.querySelector('.q-topbar-add')).toBeNull();
  });
});
