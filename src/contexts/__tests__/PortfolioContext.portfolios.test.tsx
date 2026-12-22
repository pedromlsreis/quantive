import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';

const USER = 'u1';
const PARTNER = 'u2';

type TestSubscription = { subscribed: boolean; productId: string | null; familyBeta: boolean; familyMember: boolean };
const FAMILY_BETA: TestSubscription = { subscribed: false, productId: null, familyBeta: true, familyMember: false };
const NO_FAMILY: TestSubscription = { subscribed: false, productId: null, familyBeta: false, familyMember: false };

const authState: {
  user: { id: string; email_confirmed_at: string } | null;
  loading: boolean;
  subscription: TestSubscription;
  subscriptionChecked: boolean;
} = {
  user: { id: USER, email_confirmed_at: '2026-01-01T00:00:00Z' },
  loading: false,
  subscription: FAMILY_BETA,
  subscriptionChecked: true,
};

const portfolioKeys = new Map<string, Uint8Array>();
// One data key for the session, as KeySession holds it: a new one reads as a lock and unlock.
const dataKey = new Uint8Array(32);
const keySessionMock = {
  status: 'unlocked-encrypted' as const,
  getDataKey: () => dataKey,
  getPortfolioKey: (id: string) => portfolioKeys.get(id) ?? null,
  setPortfolioKey: (id: string, key: Uint8Array) => { portfolioKeys.set(id, key); },
  forgetPortfolioKey: (id: string) => { portfolioKeys.delete(id); },
};

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => authState }));
vi.mock('@/contexts/KeySessionContext', () => ({ useKeySession: () => keySessionMock }));
vi.mock('@/contexts/CurrencyContext', () => ({
  useCurrency: () => ({ currency: { code: 'EUR', symbol: '€', position: 'after' }, allCurrencies: [], setCurrency: () => {} }),
}));
vi.mock('@/hooks/useFxRates', () => ({ useFxRates: () => ({ convertAt: (v: number) => v, rates: {}, isLoading: false }) }));
vi.mock('@/hooks/useEntitlements', () => ({ useEntitlements: () => ({ has: () => true }), devPlanOverride: () => null }));

// Personal snapshot: none, so the personal portfolio opens empty.
vi.mock('@/integrations/supabase/client', () => {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.eq = () => chain;
  chain.order = () => chain;
  chain.limit = () => Promise.resolve({ data: [], error: null });
  return { supabase: { from: () => chain } };
});

vi.mock('@/lib/portfolios', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/portfolios')>();
  return {
    ...actual,
    listPortfolios: vi.fn(),
    fetchPortfolio: vi.fn(),
    savePortfolio: vi.fn(),
    createPortfolio: vi.fn(),
    deletePortfolio: vi.fn(),
    rotatePortfolioKey: vi.fn(),
    openRevision: vi.fn(),
  };
});

vi.mock('@/lib/portfolioSharing', () => ({ removeMember: vi.fn() }));

// An import here only needs parsed content; parsing has its own tests.
vi.mock('@/lib/dataProcessor', () => ({
  parsePortfolioExcel: vi.fn(async () => ({
    facts: [{ date: new Date(2026, 1, 1), idSource: 'Imported', sourceVl: 1, currency: 'EUR' }],
    refSources: [],
    goals: [],
  })),
}));

vi.mock('@/lib/analytics', () => ({
  analytics: new Proxy({}, { get: () => vi.fn() }),
  clearAttribution: vi.fn(),
}));

const { toast } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('sonner', () => ({ toast }));

import {
  createPortfolio as createPortfolioRemote,
  fetchPortfolio,
  listPortfolios,
  openRevision,
  rotatePortfolioKey,
  savePortfolio,
  type LoadedPortfolio,
} from '@/lib/portfolios';
import { removeMember } from '@/lib/portfolioSharing';
import { PortfolioProvider, usePortfolio } from '@/contexts/PortfolioContext';

const wrapper = ({ children }: { children: React.ReactNode }) => <PortfolioProvider>{children}</PortfolioProvider>;

function loaded(id: string, name: string, revision = 1, value = 100, extra: Partial<LoadedPortfolio['meta']> = {}): LoadedPortfolio {
  return {
    meta: { id, name, ownerId: USER, revision, keyEpoch: 1, rotationDue: false, ...extra },
    portfolioKey: new Uint8Array(32).fill(id.length),
    content: {
      facts: [{ date: '2026-01-31', idSource: 'Joint account', sourceVl: value, currency: 'EUR' }],
      refSources: [{ idSource: 'Joint account', volatType: 'Non-volatile', transferableInDays: true }],
      goals: [],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  portfolioKeys.clear();
  localStorage.clear();
  authState.user = { id: USER, email_confirmed_at: '2026-01-01T00:00:00Z' };
  authState.subscription = FAMILY_BETA;
  authState.subscriptionChecked = true;
  vi.mocked(listPortfolios).mockImplementation(async () => ({ loaded: [loaded('p1', 'Joint')], failed: 0 }));
  vi.mocked(fetchPortfolio).mockImplementation(async (_c, _u, _dk, id) => (id === 'p1' ? loaded('p1', 'Joint') : null));
  vi.mocked(savePortfolio).mockImplementation(async (_client, { meta }) => ({ status: 'ok', revision: meta.revision + 1 }));
  vi.mocked(removeMember).mockResolvedValue();
});

async function renderLoaded() {
  const handle = renderHook(() => usePortfolio(), { wrapper });
  await waitFor(() => expect(handle.result.current.isLoading).toBe(false));
  return handle;
}

async function openP1() {
  const handle = await renderLoaded();
  await act(async () => { await handle.result.current.switchPortfolio('p1'); });
  return handle;
}

describe('loading', () => {
  it('lists extra portfolios at unlock and opens Personal by default', async () => {
    const { result } = await renderLoaded();
    expect(result.current.activePortfolioId).toBe('personal');
    expect(result.current.activePortfolioName).toBe('Personal');
    expect(result.current.extraPortfolios.map((p) => p.name)).toEqual(['Joint']);
    expect(portfolioKeys.has('p1')).toBe(true);
    expect(result.current.data).toBeNull();
  });

  it('reopens the portfolio the user last had open', async () => {
    localStorage.setItem(`active-portfolio:${USER}`, 'p1');
    const { result } = await renderLoaded();
    expect(result.current.activePortfolioId).toBe('p1');
    expect(result.current.activePortfolioName).toBe('Joint');
    expect(result.current.data?.facts).toHaveLength(1);
  });

  it('reads a calendar-day date as local midnight on that day', async () => {
    localStorage.setItem(`active-portfolio:${USER}`, 'p1');
    const { result } = await renderLoaded();
    const date = result.current.data!.facts[0].date;
    expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]).toEqual([2026, 0, 31, 0]);
  });

  it('opens Personal when the table is missing (migration not applied)', async () => {
    vi.mocked(listPortfolios).mockRejectedValue(new Error('relation "portfolio_members" does not exist'));
    const { result } = await renderLoaded();
    expect(result.current.activePortfolioId).toBe('personal');
    expect(result.current.extraPortfolios).toEqual([]);
  });

  it('re-keys an owned portfolio a partner has left', async () => {
    vi.mocked(listPortfolios).mockResolvedValue({ loaded: [loaded('p1', 'Joint', 3, 100, { rotationDue: true })], failed: 0 });
    const newKey = new Uint8Array(32).fill(9);
    vi.mocked(rotatePortfolioKey).mockResolvedValue({ outcome: { status: 'ok', revision: 4, keyEpoch: 2 }, portfolioKey: newKey });
    const { result } = await renderLoaded();
    await waitFor(() => expect(rotatePortfolioKey).toHaveBeenCalledTimes(1));
    expect(vi.mocked(rotatePortfolioKey).mock.calls[0][1].meta).toMatchObject({ id: 'p1', revision: 3, keyEpoch: 1 });
    await waitFor(() => expect(result.current.extraPortfolios[0]).toMatchObject({ revision: 4, keyEpoch: 2, rotationDue: false }));
    expect(portfolioKeys.get('p1')).toBe(newKey);
  });

  // Value: protects=a list or fetch read before a key rotation that lands after it never puts the retired key back, so the next save stays readable for every member;
  // fails_when=the late read replaces the new key with the retired one, and the next save encrypts under it at the new epoch;
  // why_new=the re-key test above has no read landing after the rotation; seam=none; no_claim=real rotation timing (list, fetch and rotation mocked; unit only)
  it('keeps the new key when a read from before a rotation lands after it', async () => {
    vi.mocked(listPortfolios).mockResolvedValue({ loaded: [loaded('p1', 'Joint', 3, 100, { rotationDue: true })], failed: 0 });
    const newKey = new Uint8Array(32).fill(9);
    vi.mocked(rotatePortfolioKey).mockResolvedValue({ outcome: { status: 'ok', revision: 4, keyEpoch: 2 }, portfolioKey: newKey });
    const { result, rerender } = await renderLoaded();
    await waitFor(() => expect(result.current.extraPortfolios[0]).toMatchObject({ revision: 4, keyEpoch: 2 }));
    // A reload's list and the switch's fetch both read the portfolio before the rotation committed.
    const beforeRotation = () => loaded('p1', 'Joint', 3, 100);
    vi.mocked(listPortfolios).mockImplementation(async () => ({ loaded: [beforeRotation()], failed: 0 }));
    vi.mocked(fetchPortfolio).mockImplementation(async () => beforeRotation());
    const lists = vi.mocked(listPortfolios).mock.calls.length;
    authState.user = { ...authState.user! };
    rerender();
    await waitFor(() => expect(listPortfolios).toHaveBeenCalledTimes(lists + 1));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(portfolioKeys.get('p1')).toBe(newKey);
    await act(async () => { await result.current.switchPortfolio('p1'); });
    expect(portfolioKeys.get('p1')).toBe(newKey);
    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }]); });
    await waitFor(() => expect(savePortfolio).toHaveBeenCalled());
    const saves = vi.mocked(savePortfolio).mock.calls;
    const sent = saves[saves.length - 1][1];
    expect(sent.meta).toMatchObject({ revision: 4, keyEpoch: 2 });
    expect(sent.portfolioKey).toBe(newKey);
  });

  it("leaves a portfolio shared with the user alone when it's due a rotation", async () => {
    vi.mocked(listPortfolios).mockResolvedValue({
      loaded: [loaded('p1', 'Joint', 3, 100, { rotationDue: true, ownerId: PARTNER })],
      failed: 0,
    });
    await renderLoaded();
    expect(rotatePortfolioKey).not.toHaveBeenCalled();
  });
});

describe('switching', () => {
  it('opens the fetched portfolio and remembers it', async () => {
    const { result } = await openP1();
    expect(result.current.activePortfolioId).toBe('p1');
    expect(result.current.data?.facts[0].sourceVl).toBe(100);
    expect(localStorage.getItem(`active-portfolio:${USER}`)).toBe('p1');

    await act(async () => { await result.current.switchPortfolio('personal'); });
    expect(result.current.activePortfolioId).toBe('personal');
    expect(result.current.data).toBeNull();
  });

  it('keeps demo data out of an extra portfolio', async () => {
    const { result } = await openP1();
    act(() => result.current.loadMockData());
    expect(result.current.isMockData).toBe(false);
  });
});

describe('saving', () => {
  it('saves edits in an extra portfolio against the latest revision', async () => {
    const { result } = await openP1();

    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }]); });
    await waitFor(() => expect(savePortfolio).toHaveBeenCalledTimes(1));
    expect(vi.mocked(savePortfolio).mock.calls[0][1].meta).toMatchObject({ id: 'p1', revision: 1, name: 'Joint' });

    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 175, currency: 'EUR' }]); });
    await waitFor(() => expect(savePortfolio).toHaveBeenCalledTimes(2));
    expect(vi.mocked(savePortfolio).mock.calls[1][1].meta.revision).toBe(2);
  });

  it("on a conflict, replays the edit on top of the partner's version and saves again", async () => {
    const { result } = await openP1();
    vi.mocked(savePortfolio).mockResolvedValueOnce({ status: 'conflict', revision: 4 });
    vi.mocked(fetchPortfolio).mockResolvedValueOnce(loaded('p1', 'Joint', 4, 999));

    await act(async () => { result.current.addMeasurement([{ name: 'Savings', value: 150, currency: 'EUR' }]); });
    await waitFor(() => expect(savePortfolio).toHaveBeenCalledTimes(2));
    const retry = vi.mocked(savePortfolio).mock.calls[1][1];
    expect(retry.meta.revision).toBe(4);
    expect(retry.data?.facts.map((f) => [f.idSource, f.sourceVl])).toEqual([['Joint account', 999], ['Savings', 150]]);
    await waitFor(() => expect(result.current.data?.facts.map((f) => f.sourceVl)).toEqual([999, 150]));
    await waitFor(() => expect(result.current.extraPortfolios[0].revision).toBe(5));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  // Value: protects=a partner's correction survives when this tab's save landed without an answer; fails_when=the history isn't asked for the version after this tab's own;
  // why_new=the conflict test above has every answer arrive; seam=none; no_claim=which edits are replayed (portfolioSync.test.ts; portfolios mocked, unit only)
  it('recognises its own save in the history after a lost answer', async () => {
    const { result } = await openP1();
    const entry = (value: number) => ({ ...loaded('p1', 'Joint', 3, value), content: { ...loaded('p1', 'Joint').content, facts: [{ date: '2026-01-31', idSource: 'Joint account', sourceVl: value, currency: 'EUR' }] } });
    vi.mocked(savePortfolio).mockRejectedValueOnce(new Error('AbortError'));
    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }], { date: new Date(2026, 0, 31) }); });
    await waitFor(() => expect(result.current.syncStatus).toBe('error'));

    vi.mocked(savePortfolio).mockResolvedValue({ status: 'conflict', revision: 3 });
    vi.mocked(fetchPortfolio).mockResolvedValue(entry(175));
    vi.mocked(openRevision).mockResolvedValue({ name: 'Joint', content: entry(150).content });
    await act(async () => { result.current.retrySync(); });
    await waitFor(() => expect(result.current.syncStatus).not.toBe('error'));
    expect(vi.mocked(openRevision).mock.calls[0][1]).toMatchObject({ revision: 2, meta: { id: 'p1', revision: 3 } });
    expect(result.current.data?.facts.map((f) => f.sourceVl)).toEqual([175]);
    expect(savePortfolio).toHaveBeenCalledTimes(2);
  });

  it('drops a rename that now clashes with a source the partner added, and says so', async () => {
    const { result } = await openP1();
    const theirs = loaded('p1', 'Joint', 4);
    theirs.content.refSources = [
      { idSource: 'Joint account', volatType: 'Non-volatile', transferableInDays: true },
      { idSource: 'Household', volatType: 'Non-volatile', transferableInDays: true },
    ];
    vi.mocked(savePortfolio).mockResolvedValueOnce({ status: 'conflict', revision: 4 });
    vi.mocked(fetchPortfolio).mockResolvedValueOnce(theirs);

    act(() => result.current.renameSource('Joint account', 'Household'));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('A source called "Household" already exists. Pick another name.'));
    await waitFor(() => expect(result.current.data?.refSources.map((s) => s.idSource)).toEqual(['Joint account', 'Household']));
    expect(savePortfolio).toHaveBeenCalledTimes(1);
  });

  it('leaves the portfolio when access is gone', async () => {
    const { result } = await openP1();
    vi.mocked(savePortfolio).mockResolvedValueOnce({ status: 'forbidden' });

    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }]); });
    await waitFor(() => expect(result.current.activePortfolioId).toBe('personal'));
    expect(result.current.extraPortfolios).toEqual([]);
    expect(portfolioKeys.has('p1')).toBe(false);
  });

  it("picks up a partner's save when the window regains focus", async () => {
    const { result } = await openP1();
    vi.mocked(fetchPortfolio).mockResolvedValueOnce(loaded('p1', 'Joint', 7, 555));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(result.current.data?.facts[0].sourceVl).toBe(555));
    expect(result.current.extraPortfolios[0].revision).toBe(7);
  });
});

describe('managing', () => {
  it('creates a portfolio and opens it', async () => {
    vi.mocked(createPortfolioRemote).mockResolvedValue({ ...loaded('p2', 'Company'), content: { facts: [], refSources: [], goals: [] } });
    vi.mocked(fetchPortfolio).mockImplementation(async (_c, _u, _dk, id) =>
      id === 'p2' ? { ...loaded('p2', 'Company'), content: { facts: [], refSources: [], goals: [] } } : loaded('p1', 'Joint'));
    const { result } = await renderLoaded();

    let ok = false;
    await act(async () => { ok = await result.current.createPortfolio('  Company '); });
    expect(ok).toBe(true);
    expect(vi.mocked(createPortfolioRemote).mock.calls[0][3]).toBe('Company');
    expect(result.current.activePortfolioId).toBe('p2');
    expect(result.current.data).toBeNull();
  });

  // Value: protects=a portfolio created while an older list was loading survives that list landing;
  // fails_when=the older list, read before the portfolio existed, runs its cleanup and disposes the new portfolio's sync;
  // why_new=the create test above has no list in flight; seam=none; no_claim=real request timing (list and create mocked; unit only)
  it('keeps a portfolio created while an older list was loading', async () => {
    const company = () => ({ ...loaded('p2', 'Company'), content: { facts: [], refSources: [], goals: [] } });
    vi.mocked(createPortfolioRemote).mockResolvedValue(company());
    vi.mocked(fetchPortfolio).mockImplementation(async (_c, _u, _dk, id) => (id === 'p2' ? company() : loaded('p1', 'Joint')));
    const { result, rerender } = await renderLoaded();
    // A reload's list hangs: it was read before Company existed.
    let land!: () => void;
    vi.mocked(listPortfolios).mockImplementationOnce(() => new Promise((resolve) => {
      land = () => resolve({ loaded: [loaded('p1', 'Joint')], failed: 0 });
    }));
    authState.user = { ...authState.user! };
    rerender();
    await waitFor(() => expect(listPortfolios).toHaveBeenCalledTimes(2));
    await act(async () => { await result.current.createPortfolio('Company'); });
    expect(result.current.activePortfolioId).toBe('p2');
    await act(async () => { land(); await new Promise((r) => setTimeout(r, 0)); });
    expect(result.current.extraPortfolios.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('refuses a name that is already used, without calling the server', async () => {
    const { result } = await renderLoaded();
    let ok = true;
    await act(async () => { ok = await result.current.createPortfolio('personal'); });
    expect(ok).toBe(false);
    await act(async () => { ok = await result.current.createPortfolio('JOINT'); });
    expect(ok).toBe(false);
    expect(createPortfolioRemote).not.toHaveBeenCalled();
  });

  it('renames through the portfolio sync', async () => {
    const { result } = await renderLoaded();
    let ok = false;
    await act(async () => { ok = await result.current.renamePortfolio('p1', 'Household'); });
    expect(ok).toBe(true);
    expect(vi.mocked(savePortfolio).mock.calls[0][1].meta).toMatchObject({ name: 'Household', revision: 1 });
    expect(result.current.extraPortfolios[0]).toMatchObject({ name: 'Household', revision: 2 });
  });

  it('removes the partner, then re-keys the portfolio', async () => {
    const { result } = await openP1();
    vi.mocked(rotatePortfolioKey).mockResolvedValue({ outcome: { status: 'ok', revision: 2, keyEpoch: 2 }, portfolioKey: new Uint8Array(32).fill(4) });
    let ok = false;
    await act(async () => { ok = await result.current.removePartner('p1', PARTNER); });
    expect(ok).toBe(true);
    expect(removeMember).toHaveBeenCalledWith(expect.anything(), 'p1', PARTNER);
    expect(rotatePortfolioKey).toHaveBeenCalledTimes(1);
    expect(result.current.extraPortfolios[0]).toMatchObject({ keyEpoch: 2, revision: 2, rotationDue: false });
  });

  it('leaves a shared portfolio and returns to Personal', async () => {
    vi.mocked(listPortfolios).mockResolvedValue({ loaded: [loaded('p1', 'Joint', 1, 100, { ownerId: PARTNER })], failed: 0 });
    vi.mocked(fetchPortfolio).mockResolvedValue(loaded('p1', 'Joint', 1, 100, { ownerId: PARTNER }));
    const { result } = await openP1();
    let ok = false;
    await act(async () => { ok = await result.current.leavePortfolio('p1'); });
    expect(ok).toBe(true);
    expect(removeMember).toHaveBeenCalledWith(expect.anything(), 'p1', USER);
    expect(result.current.activePortfolioId).toBe('personal');
    expect(result.current.extraPortfolios).toEqual([]);
  });

  it('restores an earlier version as a new save', async () => {
    const { result } = await openP1();
    vi.mocked(openRevision).mockResolvedValue({
      name: 'Joint',
      content: {
        facts: [{ date: '2025-12-31', idSource: 'Joint account', sourceVl: 42, currency: 'EUR' }],
        refSources: [{ idSource: 'Joint account', volatType: 'Non-volatile', transferableInDays: true }],
        goals: [],
      },
    });
    let ok = false;
    await act(async () => { ok = await result.current.restorePortfolioVersion('p1', 1); });
    expect(ok).toBe(true);
    expect(vi.mocked(savePortfolio).mock.calls[0][1].data?.facts.map((f) => f.sourceVl)).toEqual([42]);
    expect(result.current.data?.facts.map((f) => f.sourceVl)).toEqual([42]);
  });
});

describe('without Family', () => {
  it("keeps the owner's portfolio readable but refuses edits", async () => {
    authState.subscription = NO_FAMILY;
    const { result } = await openP1();
    expect(result.current.readOnlyReason).toBe('needs_family');
    expect(result.current.data?.facts).toHaveLength(1);

    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }]); });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/needs the Family plan/));
    expect(result.current.data?.facts.map((f) => f.sourceVl)).toEqual([100]);
    let renamed = true;
    await act(async () => { renamed = await result.current.renamePortfolio('p1', 'Company'); });
    expect(renamed).toBe(false);
    let restored = true;
    await act(async () => { restored = await result.current.restorePortfolioVersion('p1', 1); });
    expect(restored).toBe(false);
    expect(savePortfolio).not.toHaveBeenCalled();
  });

  // Value: protects=a spreadsheet import into a read-only portfolio is refused with the reason and never reported as imported;
  // fails_when=loadFile ignores the refused op and toasts "Imported N values" anyway;
  // why_new=no test calls loadFile, and the read-only test above covers typed edits only; seam=none; no_claim=spreadsheet parsing (parsePortfolioExcel mocked; unit only)
  it('refuses a spreadsheet import without reporting it imported', async () => {
    authState.subscription = NO_FAMILY;
    const { result } = await openP1();
    const file = { name: 'balances.xlsx', arrayBuffer: async () => new ArrayBuffer(0) } as unknown as File;
    await act(async () => { await result.current.loadFile(file); });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/needs the Family plan/));
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.data?.facts.map((f) => f.sourceVl)).toEqual([100]);
    expect(savePortfolio).not.toHaveBeenCalled();
  });

  it("follows the owner's plan for a partner", async () => {
    vi.mocked(listPortfolios).mockResolvedValue({ loaded: [loaded('p1', 'Joint', 1, 100, { ownerId: PARTNER })], failed: 0 });
    vi.mocked(fetchPortfolio).mockResolvedValue(loaded('p1', 'Joint', 1, 100, { ownerId: PARTNER }));
    // The partner's own plan doesn't matter: the owner's Family covers them.
    authState.subscription = { ...NO_FAMILY, familyMember: true };
    const { result, rerender } = await openP1();
    expect(result.current.readOnlyReason).toBeNull();

    authState.subscription = { ...FAMILY_BETA, familyMember: false };
    rerender();
    expect(result.current.readOnlyReason).toBe('owner_needs_family');
    await act(async () => { result.current.addMeasurement([{ name: 'Joint account', value: 150, currency: 'EUR' }]); });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/has ended/));
    expect(savePortfolio).not.toHaveBeenCalled();
  });

  it('stays editable until the plan is known, and never limits Personal', async () => {
    authState.subscription = NO_FAMILY;
    authState.subscriptionChecked = false;
    const { result, rerender } = await openP1();
    expect(result.current.readOnlyReason).toBeNull();

    authState.subscriptionChecked = true;
    rerender();
    expect(result.current.readOnlyReason).toBe('needs_family');
    await act(async () => { await result.current.switchPortfolio('personal'); });
    expect(result.current.readOnlyReason).toBeNull();
  });
});

describe('user switch', () => {
  it('resets to Personal and forgets the remembered portfolio', async () => {
    localStorage.setItem(`active-portfolio:${USER}`, 'p1');
    const { result, rerender } = await renderLoaded();
    expect(result.current.activePortfolioId).toBe('p1');

    authState.user = null;
    rerender();
    await waitFor(() => expect(result.current.activePortfolioId).toBe('personal'));
    expect(result.current.extraPortfolios).toEqual([]);
    expect(localStorage.getItem(`active-portfolio:${USER}`)).toBeNull();
  });
});
