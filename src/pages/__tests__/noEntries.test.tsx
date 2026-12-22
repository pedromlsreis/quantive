import { describe, it, expect, vi } from 'vitest';
import type { ComponentType } from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { PortfolioData } from '@/lib/types';

// The real client throws without its env variables, which CI doesn't set.
vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
vi.mock('@/contexts/PortfolioContext', () => ({ usePortfolio: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' }, checkSubscription: vi.fn() }) }));
vi.mock('@/contexts/KeySessionContext', () => ({ useKeySession: () => ({ status: 'unlocked-encrypted' }) }));
vi.mock('@/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ currency: { code: 'EUR', name: 'Euro', symbol: '€', locale: 'de-DE' } }),
}));
vi.mock('@/contexts/PreferencesContext', () => ({ usePreferences: () => ({ numberLocale: 'en-GB' }) }));
vi.mock('@/hooks/useFxRates', () => ({ useFxRates: () => ({ convertAt: (v: number) => v }) }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => ({ has: () => true }) }));
// The sections a portfolio with entries shows; none belongs on a page without any.
vi.mock('@/components/dashboard/NetWorthHero', () => ({ NetWorthHero: () => null }));
vi.mock('@/components/dashboard/NetWorthChart', () => ({ NetWorthChart: () => null }));
vi.mock('@/components/dashboard/OverviewSections', () => ({ WhatMoved: () => null, AllocationSummary: () => null, YearByYear: () => null }));
vi.mock('@/components/performance/BenchmarkOverlay', () => ({ BenchmarkOverlay: () => null }));
vi.mock('@/components/performance/DownsideStats', () => ({ DownsideStats: () => null }));
vi.mock('@/components/performance/MonthSummaryTable', () => ({ MonthSummaryTable: () => null }));
vi.mock('@/components/export/PdfReportButton', () => ({ PdfReportButton: () => null }));
vi.mock('@/components/sources/MeasurementHistoryModal', () => ({ MeasurementHistoryModal: () => null }));

import { usePortfolio } from '@/contexts/PortfolioContext';
import Index from '../Index';
import AllocationsPage from '../AllocationsPage';
import ForecastPage from '../ForecastPage';
import PerformancePage from '../PerformancePage';
import SourcesPage from '../SourcesPage';

const goalOnly: PortfolioData = {
  facts: [],
  refSources: [],
  goals: [{ id: 'g1', name: 'House deposit', targetAmount: 50_000, targetCurrency: 'EUR', targetDate: '2030-01-01', createdAt: '2026-01-01T00:00:00.000Z' }],
};
const PAGES: Array<[string, ComponentType]> = [
  ['Overview', Index],
  ['Allocations', AllocationsPage],
  ['Forecast', ForecastPage],
  ['Performance', PerformancePage],
  ['Sources', SourcesPage],
];

function show(Page: ComponentType, data: PortfolioData | null) {
  vi.mocked(usePortfolio).mockReturnValue({
    data, isLoading: false, isMockData: false, snapshots: [], allSnapshots: [], portfolioParts: [],
    activePortfolioId: 'personal', lastCurrencyBySource: new Map(),
  } as unknown as ReturnType<typeof usePortfolio>);
  render(<MemoryRouter><Page /></MemoryRouter>);
}

describe('Pages before the first entry', () => {
  // Value: protects=a portfolio holding a goal but no entries still gets each page's first-entry state;
  // fails_when=a page treats any stored content as entries and renders its sections with nothing in them;
  // why_new=the page tests cover All portfolios only; seam=none; no_claim=how such a portfolio loads (PortfolioContext mocked; component only)
  it.each(PAGES)('%s offers the first entry when only a goal exists', (_name, Page) => {
    show(Page, goalOnly);
    expect(screen.getByRole('button', { name: 'Add your first entry' })).toBeInTheDocument();
  });

  // Value: protects=demo data can't stand in for a stored goal, which the entry that replaces the demo would then overwrite;
  // fails_when=the first-entry state offers the demo whatever the portfolio holds;
  // why_new=nothing tests when the demo is offered; seam=none; no_claim=none beyond protects (component only)
  it.each(PAGES)('%s offers the demo only while nothing is stored', (_name, Page) => {
    show(Page, goalOnly);
    expect(screen.queryByRole('button', { name: 'Try demo' })).toBeNull();
  });

  it('offers the demo in an empty portfolio', () => {
    show(Index, null);
    expect(screen.getByRole('button', { name: 'Try demo' })).toBeInTheDocument();
  });
});
