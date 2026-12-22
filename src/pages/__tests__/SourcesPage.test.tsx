import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { PortfolioData } from '@/lib/types';

const { toast } = vi.hoisted(() => ({ toast: { info: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/contexts/PortfolioContext', () => ({ usePortfolio: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ currency: { code: 'EUR', name: 'Euro', symbol: '€', locale: 'de-DE' } }),
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ numberLocale: 'en-GB' }) }));
// Only whose history it shows matters here.
vi.mock('@/components/sources/MeasurementHistoryModal', () => ({
  MeasurementHistoryModal: ({ open, idSource }: { open: boolean; idSource: string | null }) =>
    (open ? <div role="dialog">{`Entries for ${idSource}`}</div> : null),
}));

import { usePortfolio } from '@/contexts/PortfolioContext';
import SourcesPage from '../SourcesPage';

/** A source left without entries, such as after its last one was deleted. */
const cashOnly: PortfolioData = {
  facts: [],
  refSources: [{ idSource: 'Cash', volatType: 'Non-volatile', transferableInDays: true }],
  goals: [],
};
const renameSource = vi.fn();

function openPortfolio(activePortfolioId: string) {
  vi.mocked(usePortfolio).mockReturnValue({
    data: cashOnly, isLoading: false, allSnapshots: [], activePortfolioId,
    updateRefSource: vi.fn(), renameSource, lastCurrencyBySource: new Map(),
  } as unknown as ReturnType<typeof usePortfolio>);
}
const page = <MemoryRouter><SourcesPage /></MemoryRouter>;

function choose(action: string) {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Cash' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: action }));
}

beforeEach(() => { vi.clearAllMocks(); });

describe('Sources page', () => {
  // Value: protects=a source without entries stays listed with its settings;
  // fails_when=the page shows the first-entry state for any portfolio without entries;
  // why_new=noEntries.test.tsx has no sources either; seam=none; no_claim=how a source comes to have none (PortfolioContext mocked; component only)
  it('lists a source that has no entries', () => {
    openPortfolio('personal');
    render(page);
    expect(screen.getByRole('row', { name: /Cash.*No entries yet/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add your first entry' })).toBeNull();
  });

  // Value: protects=an edit begun in one portfolio never lands on a source of the same name in another;
  // fails_when=the inline editor or the entries dialog stays open when another portfolio opens under it;
  // why_new=the tests above stay in one portfolio; seam=none; no_claim=what opens another portfolio (PortfolioContext mocked; component only)
  it.each([
    ['name field', 'Rename source', () => screen.queryByRole('textbox', { name: 'Rename Cash' })],
    ['entries dialog', 'Edit values', () => screen.queryByRole('dialog')],
  ])('closes the %s and says so when another portfolio opens', (_what, action, editor) => {
    openPortfolio('personal');
    const { rerender } = render(page);
    choose(action);
    expect(editor()).toBeInTheDocument();
    openPortfolio('p1');
    rerender(<MemoryRouter><SourcesPage /></MemoryRouter>);
    expect(editor()).toBeNull();
    expect(renameSource).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/closed.*nothing was saved/i));
  });
});
