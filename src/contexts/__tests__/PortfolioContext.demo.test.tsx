import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';

// The demo stands in for a guest's portfolio without touching it. Signed-in
// demo edits are covered in PortfolioContext.allPortfolios.test.tsx.

const authState = {
  user: null,
  loading: false,
  subscription: { subscribed: false, productId: null },
};

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => authState }));
vi.mock('@/contexts/KeySessionContext', () => ({
  useKeySession: () => ({ status: 'locked', getDataKey: () => null }),
}));
vi.mock('@/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ currency: { code: 'EUR', symbol: '€', position: 'after' }, allCurrencies: [], setCurrency: () => {} }),
}));
vi.mock('@/hooks/useFxRates', () => ({ useFxRates: () => ({ convertAt: (v: number) => v, rates: {}, isLoading: false }) }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => ({ has: () => true }), devPlanOverride: () => null }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => { throw new Error('a guest never reads the cloud'); } } }));
vi.mock('@/lib/analytics', () => ({
  analytics: new Proxy({}, { get: () => vi.fn() }),
  clearAttribution: vi.fn(),
}));

const { toast } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('sonner', () => ({ toast }));

import { PortfolioProvider, usePortfolio } from '@/contexts/PortfolioContext';

const wrapper = ({ children }: { children: React.ReactNode }) => <PortfolioProvider>{children}</PortfolioProvider>;

const stored = () => localStorage.getItem('portfolio-data');

/** The guest's own portfolio: one entry and one goal. */
function seedOwn() {
  localStorage.setItem('portfolio-data', JSON.stringify({
    facts: [{ date: new Date(2026, 0, 15), idSource: 'Checking', sourceVl: 1000, currency: 'EUR' }],
    refSources: [{ idSource: 'Checking', volatType: 'Non-volatile', transferableInDays: true }],
    goals: [{ id: 'g1', name: 'House deposit', targetAmount: 50_000, targetCurrency: 'EUR', targetDate: '2030-01-01', createdAt: '2026-01-15T00:00:00.000Z' }],
  }));
}

function openApp() {
  return renderHook(() => usePortfolio(), { wrapper }).result;
}

const own = (p: ReturnType<typeof usePortfolio>) => p.data?.facts.map((f) => [f.idSource, f.sourceVl]);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  authState.loading = false;
});

describe("The demo and a guest's own entries", () => {
  // Value: protects=opening /demo directly leaves the guest's stored entries alone and shows the demo;
  // fails_when=the guest load that runs after the demo opened deletes what's stored, or opens it over the demo;
  // why_new=no test has a guest with entries open the demo; seam=none; no_claim=the /demo route itself (E2E)
  it('keeps them when /demo is the first page opened', async () => {
    seedOwn();
    const before = stored();
    authState.loading = true;
    const { result, rerender } = renderHook(() => {
      const portfolio = usePortfolio();
      const { loadMockData } = portfolio;
      const ready = !authState.loading;
      // As DemoRedirect does: its effect runs before the provider's own.
      useEffect(() => { if (ready) loadMockData(); }, [ready, loadMockData]);
      return portfolio;
    }, { wrapper });
    authState.loading = false;
    rerender();
    await waitFor(() => expect(result.current.isMockData).toBe(true));
    expect(result.current.data!.facts.length).toBeGreaterThan(1);
    expect(stored()).toBe(before);
  });

  // Value: protects=a reload after the demo opens the guest's own entries, also when an older version marked the demo as open;
  // fails_when=the mark makes the next load delete the stored entries;
  // why_new=no test reloads after the demo; seam=none; no_claim=a real page reload (E2E)
  it('opens them again after a reload', async () => {
    seedOwn();
    localStorage.setItem('portfolio-data-is-mock', 'true');
    const result = openApp();
    await waitFor(() => expect(own(result.current)).toEqual([['Checking', 1000]]));
    expect(result.current.isMockData).toBe(false);
    expect(result.current.goals.map((g) => g.name)).toEqual(['House deposit']);
  });

  // Value: protects="Use my own numbers" brings back the entries the guest already has;
  // fails_when=leaving the demo deletes them or shows an empty portfolio;
  // why_new=no test leaves the demo; seam=none; no_claim=the button (DemoBanner.test.tsx)
  it('brings them back when the demo is left', async () => {
    seedOwn();
    const before = stored();
    const result = openApp();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    act(() => { result.current.loadMockData(); });
    act(() => { result.current.leaveDemo(); });
    expect(result.current.isMockData).toBe(false);
    expect(own(result.current)).toEqual([['Checking', 1000]]);
    expect(stored()).toBe(before);
  });

  // Value: protects=an entry of the guest's own made while the demo shows joins their stored entries and goals;
  // fails_when=it replaces them, or saves the demo's rows with it;
  // why_new=the import test covers a guest with nothing stored; seam=none; no_claim=none
  it('adds an entry made on the demo to them', async () => {
    seedOwn();
    const result = openApp();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    act(() => { result.current.loadMockData(); });
    let kept: unknown;
    act(() => { kept = result.current.addMeasurement([{ name: 'Savings', value: 200, currency: 'EUR' }]); });
    expect(kept).toBe(true);
    expect(result.current.isMockData).toBe(false);
    expect(own(result.current)).toEqual([['Checking', 1000], ['Savings', 200]]);
    const saved = JSON.parse(stored()!) as { facts: { idSource: string }[]; goals: { name: string }[] };
    expect(saved.facts.map((f) => f.idSource)).toEqual(['Checking', 'Savings']);
    expect(saved.goals.map((g) => g.name)).toEqual(['House deposit']);
  });
});

describe('Changes made to the demo', () => {
  // Value: protects=demo figures never become the guest's own through an edit, and the guest is told it isn't kept;
  // fails_when=editing an entry or adding a goal on the demo writes the demo to storage, or the edit doesn't show;
  // why_new=no test edits the demo; seam=none; no_claim=none
  it('show on screen, are not stored, and say so', async () => {
    seedOwn();
    const before = stored();
    const result = openApp();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    act(() => { result.current.loadMockData(); });
    const { date, idSource } = result.current.data!.facts[0];
    act(() => { result.current.updateMeasurement(date, idSource, { sourceVl: 424_242 }); });
    act(() => { result.current.addGoal({ name: 'Boat', targetAmount: 9000, targetCurrency: 'EUR', targetDate: '2030-01-01' }); });
    expect(result.current.data!.facts[0].sourceVl).toBe(424_242);
    expect(result.current.goals.map((g) => g.name)).toContain('Boat');
    expect(result.current.isMockData).toBe(true);
    expect(stored()).toBe(before);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/demo aren't saved/), { id: 'demo-not-saved' });
  });

  // Value: protects=undoing a delete made on the demo can't add the demo's entry to the guest's own;
  // fails_when=Undo, pressed after leaving the demo, restores into whatever is open;
  // why_new=the undo tests stay on one portfolio; seam=none; no_claim=the toast itself (sonner mocked)
  it("can't be undone into the guest's own entries", async () => {
    seedOwn();
    const before = stored();
    const result = openApp();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    act(() => { result.current.loadMockData(); });
    const { date, idSource } = result.current.data!.facts[0];
    act(() => { result.current.deleteMeasurement(date, idSource); });
    const undo = toast.success.mock.calls.at(-1)![1] as { action: { onClick: () => void } };
    act(() => { result.current.leaveDemo(); });
    act(() => { undo.action.onClick(); });
    expect(own(result.current)).toEqual([['Checking', 1000]]);
    expect(stored()).toBe(before);
  });
});
