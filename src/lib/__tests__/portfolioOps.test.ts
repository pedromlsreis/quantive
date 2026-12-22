import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyOp, REPLACE_DROPPED, replayOps, type PortfolioOp } from '../portfolioOps';
import type { PortfolioData } from '../types';

const day = (d: number) => new Date(2026, 8, d);

afterEach(() => { vi.unstubAllEnvs(); });

function base(): PortfolioData {
  return {
    facts: [
      { date: day(1), idSource: 'Savings', sourceVl: 1000, currency: 'EUR' },
      { date: day(1), idSource: 'Brokerage', sourceVl: 5000, currency: 'EUR' },
    ],
    refSources: [
      { idSource: 'Savings', volatType: 'Non-volatile', transferableInDays: true },
      { idSource: 'Brokerage', volatType: 'Volatile', transferableInDays: false },
    ],
    goals: [
      { id: 'g1', name: 'House', targetAmount: 50000, targetCurrency: 'EUR', targetDate: '2030-01-01', createdAt: '2026-01-01T00:00:00Z' },
    ],
  };
}

const values = (data: PortfolioData | null) =>
  (data?.facts ?? []).map((f) => `${f.date.getDate()}:${f.idSource}=${f.sourceVl}`).sort();

describe('applyOp', () => {
  it('adds a new day and any new source', () => {
    const r = applyOp(base(), { type: 'addEntries', date: day(2), entries: [{ name: 'Savings', value: 1100, currency: 'EUR' }, { name: 'Cash', value: 50, currency: 'EUR', isLiquid: true }] });
    expect(r.changed).toBe(true);
    expect(values(r.data)).toEqual(['1:Brokerage=5000', '1:Savings=1000', '2:Cash=50', '2:Savings=1100']);
    expect(r.data?.refSources.map((s) => s.idSource)).toEqual(['Savings', 'Brokerage', 'Cash']);
    expect(r.data?.refSources[2]).toMatchObject({ volatType: 'Unknown', transferableInDays: true });
  });

  it('replaces the whole day when the day already has entries', () => {
    const r = applyOp(base(), { type: 'addEntries', date: day(1), entries: [{ name: 'Savings', value: 1200, currency: 'EUR' }] });
    expect(values(r.data)).toEqual(['1:Savings=1200']);
  });

  // Value: protects=an import keeps the goals of the portfolio it lands in, while a restored version brings its own;
  // fails_when=replaceAll ignores keepGoals, or keeps the current goals without it;
  // why_new=the replay test below only covers dropping a replaceAll; seam=none; no_claim=which caller sets keepGoals (unit only)
  it('replaces everything, keeping the goals only when asked to', () => {
    const data = { facts: [], refSources: [], goals: [] };
    expect(applyOp(base(), { type: 'replaceAll', data, keepGoals: true }).data?.goals).toEqual(base().goals);
    expect(applyOp(base(), { type: 'replaceAll', data }).data?.goals).toEqual([]);
    expect(applyOp(null, { type: 'replaceAll', data, keepGoals: true }).data?.goals).toEqual([]);
  });

  // Value: protects=a correction to a day an old import brought in counts, instead of sitting beside the imported value, which charts then prefer;
  // fails_when=a day's entries are matched by their exact time: imports were stored at UTC midnight, entries at local midnight;
  // why_new=the replacement test above stores its day at local midnight; seam=none; no_claim=new imports (dataProcessor.parsing.test.ts)
  it('replaces a day stored at another time of the same day', () => {
    const stored = { ...base(), facts: base().facts.map((f) => ({ ...f, date: new Date(2026, 8, 1, 2) })) };
    const r = applyOp(stored, { type: 'addEntries', date: day(1), entries: [{ name: 'Savings', value: 1200, currency: 'EUR' }] });
    expect(values(r.data)).toEqual(['1:Savings=1200']);
  });

  // Value: protects=an entry made in the Americas leaves the next day's imported values alone; fails_when=an old import's UTC midnight is read as a local time, which is the evening before there;
  // why_new=the test above runs where both times fall on one day; seam=none; no_claim=none
  it('matches an old import by the day its sheet said', () => {
    vi.stubEnv('TZ', 'America/New_York');
    const old = { ...base(), facts: [{ date: new Date('2026-02-01'), idSource: 'Savings', sourceVl: 110, currency: 'EUR' as const }] };
    const enter = (date: Date) => applyOp(old, { type: 'addEntries', date, entries: [{ name: 'Savings', value: 100, currency: 'EUR' }] }).data!.facts.map((f) => f.sourceVl);
    expect(enter(new Date(2026, 0, 31))).toEqual([110, 100]);
    expect(enter(new Date(2026, 1, 1))).toEqual([100]);
  });

  it('starts a portfolio from nothing', () => {
    const r = applyOp(null, { type: 'addEntries', date: day(3), entries: [{ name: 'Savings', value: 10, currency: 'EUR' }] });
    expect(r.data).toMatchObject({ refSources: [{ idSource: 'Savings' }], goals: [] });
  });

  it('edits, deletes and restores one entry by (date, source)', () => {
    const edited = applyOp(base(), { type: 'updateEntry', date: day(1), idSource: 'Savings', patch: { sourceVl: 999 } });
    expect(values(edited.data)).toContain('1:Savings=999');
    expect(applyOp(base(), { type: 'updateEntry', date: day(1), idSource: 'Savings', patch: { sourceVl: 1000 } }).changed).toBe(false);

    const removed = base().facts.filter((f) => f.idSource === 'Savings');
    const deleted = applyOp(base(), { type: 'deleteEntry', date: day(1), idSource: ' Savings ' });
    expect(values(deleted.data)).toEqual(['1:Brokerage=5000']);
    const restored = applyOp(deleted.data, { type: 'restoreEntries', facts: removed });
    expect(values(restored.data)).toEqual(['1:Brokerage=5000', '1:Savings=1000']);
    // A second restore finds the slot taken and changes nothing.
    expect(applyOp(restored.data, { type: 'restoreEntries', facts: removed }).changed).toBe(false);
  });

  it('renames a source everywhere, refusing a name another source has', () => {
    const r = applyOp(base(), { type: 'renameSource', from: 'Savings', to: 'Emergency fund' });
    expect(r.data?.refSources.map((s) => s.idSource)).toEqual(['Emergency fund', 'Brokerage']);
    expect(values(r.data)).toContain('1:Emergency fund=1000');

    const clash = applyOp(base(), { type: 'renameSource', from: 'Savings', to: 'brokerage' });
    expect(clash).toMatchObject({ changed: false, rejection: 'A source called "brokerage" already exists. Pick another name.' });
  });

  it('updates source settings only when something differs', () => {
    expect(applyOp(base(), { type: 'updateSource', idSource: 'Savings', patch: { isPaused: true } }).changed).toBe(true);
    expect(applyOp(base(), { type: 'updateSource', idSource: 'Savings', patch: { volatType: 'Non-volatile' } }).changed).toBe(false);
  });

  it('adds, edits and archives goals', () => {
    const goal = { id: 'g2', name: 'Car', targetAmount: 20000, targetCurrency: 'EUR' as const, targetDate: '2028-01-01', createdAt: '2026-09-01T00:00:00Z' };
    const added = applyOp(base(), { type: 'addGoal', goal });
    expect(added.data?.goals.map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(applyOp(added.data, { type: 'updateGoal', id: 'g2', patch: { name: ' Van ' } }).data?.goals[1].name).toBe('Van');
    const archived = applyOp(added.data, { type: 'archiveGoal', id: 'g1', archivedAt: '2026-09-30T00:00:00Z' });
    expect(archived.data?.goals[0].archivedAt).toBe('2026-09-30T00:00:00Z');
  });
});

describe('editing something that is gone', () => {
  // Value: protects=an edit to an entry or goal someone else removed is reported, on the spot and when an unsaved edit is replayed;
  // fails_when=it passes for an edit that changed nothing, so the form says it was saved or the replay drops it silently;
  // why_new=the edit tests above only edit what exists; seam=none; no_claim=how the messages show (PortfolioContext and MeasurementHistoryModal tests)
  it.each([
    ['entry', { type: 'updateEntry', date: day(9), idSource: 'Savings', patch: { sourceVl: 1 } }],
    ['goal', { type: 'updateGoal', id: 'gone', patch: { name: 'Flat' } }],
  ] as [string, PortfolioOp][])('is refused for an %s, with the reason', (what, op) => {
    const gone = expect.stringMatching(new RegExp(`${what}.* no longer there`));
    expect(applyOp(base(), op)).toMatchObject({ changed: false, rejection: gone });
    expect(applyOp(null, op)).toMatchObject({ changed: false, rejection: gone });
    expect(replayOps(base(), [op])).toMatchObject({ data: base(), kept: [], dropped: [gone] });
  });
});

describe('applying an op twice changes nothing the second time', () => {
  // A save can land while its response is lost; the retry replays ops the
  // stored version already contains.
  const goal = { id: 'g2', name: 'Car', targetAmount: 20000, targetCurrency: 'EUR' as const, targetDate: '2028-01-01', createdAt: '2026-09-01T00:00:00Z' };
  const ops: PortfolioOp[] = [
    { type: 'addEntries', date: day(2), entries: [{ name: 'Savings', value: 1100, currency: 'EUR' }] },
    { type: 'updateEntry', date: day(1), idSource: 'Savings', patch: { sourceVl: 1 } },
    { type: 'deleteEntry', date: day(1), idSource: 'Brokerage' },
    { type: 'updateSource', idSource: 'Savings', patch: { category: 'Bank' } },
    { type: 'renameSource', from: 'Savings', to: 'Emergency fund' },
    { type: 'addGoal', goal },
    { type: 'updateGoal', id: 'g1', patch: { targetAmount: 60000 } },
    { type: 'archiveGoal', id: 'g1', archivedAt: '2026-09-30T00:00:00Z' },
  ];

  it.each(ops.map((op) => [op.type, op] as const))('%s', (_type, op) => {
    const once = applyOp(base(), op);
    expect(once.changed).toBe(true);
    const twice = applyOp(once.data, op);
    expect(twice.changed).toBe(false);
    expect(twice.rejection).toBeUndefined();
  });
});

describe('replayOps', () => {
  it("keeps both people's edits when they touched different days", () => {
    // Partner saved a new day; this tab's unsaved edit changed another day.
    const theirs = applyOp(base(), { type: 'addEntries', date: day(5), entries: [{ name: 'Brokerage', value: 5500, currency: 'EUR' }] }).data;
    const mine: PortfolioOp[] = [{ type: 'addEntries', date: day(3), entries: [{ name: 'Savings', value: 1050, currency: 'EUR' }] }];
    const r = replayOps(theirs, mine);
    expect(r.dropped).toEqual([]);
    expect(values(r.data)).toEqual(['1:Brokerage=5000', '1:Savings=1000', '3:Savings=1050', '5:Brokerage=5500']);
  });

  it('carries an edit made under the old name over a rename', () => {
    // This tab renamed first; the partner's version still has the old name
    // and a new entry under it. The rename replays onto their entry too.
    const theirs = applyOp(base(), { type: 'addEntries', date: day(4), entries: [{ name: 'Savings', value: 1300, currency: 'EUR' }] }).data;
    const r = replayOps(theirs, [{ type: 'renameSource', from: 'Savings', to: 'Emergency fund' }]);
    expect(values(r.data)).toEqual(['1:Brokerage=5000', '1:Emergency fund=1000', '4:Emergency fund=1300']);
  });

  it('drops a rename that now clashes and says why', () => {
    const theirs = applyOp(base(), { type: 'addEntries', date: day(4), entries: [{ name: 'Emergency fund', value: 1, currency: 'EUR' }] }).data;
    const r = replayOps(theirs, [
      { type: 'renameSource', from: 'Savings', to: 'Emergency fund' },
      { type: 'updateGoal', id: 'g1', patch: { name: 'Flat' } },
    ]);
    expect(r.dropped).toEqual(['A source called "Emergency fund" already exists. Pick another name.']);
    expect(r.kept.map((op) => op.type)).toEqual(['updateGoal']);
    expect(r.data?.goals[0].name).toBe('Flat');
  });

  it('still reports an edit to an entry someone else removed, whatever came after it', () => {
    const theirs = applyOp(base(), { type: 'deleteEntry', date: day(1), idSource: 'Savings' }).data;
    const r = replayOps(theirs, [
      { type: 'updateEntry', date: day(1), idSource: 'Savings', patch: { sourceVl: 1050 } },
      { type: 'renameSource', from: 'Savings', to: 'Emergency fund' },
    ]);
    expect(r.dropped).toEqual([expect.stringMatching(/no longer there/)]);
  });

  // Value: protects=a partner's value under a name you were about to rename to is never replaced by yours;
  // fails_when=a replayed edit follows its later rename although the source still has its old name;
  // why_new=nobody has the new name in the test above; seam=none; no_claim=none
  it("leaves a partner's entry alone when the rename has not happened", () => {
    const theirs = applyOp(base(), { type: 'addEntries', date: day(1), entries: [{ name: 'Cash', value: 900, currency: 'EUR' }] }).data;
    const r = replayOps(theirs, [
      { type: 'updateEntry', date: day(1), idSource: 'Savings', patch: { sourceVl: 2 } },
      { type: 'renameSource', from: 'Savings', to: 'Cash' },
    ]);
    expect(values(r.data)).toEqual(['1:Cash=900']);
    expect(r.dropped).toEqual([expect.stringMatching(/no longer there/), expect.stringMatching(/already exists/)]);
  });

  // Value: protects=a change to a source someone else renamed is reported instead of vanishing;
  // fails_when=updating a source that isn't there counts as nothing to change;
  // why_new=the tests above report entries, goals and renames only; seam=none; no_claim=none
  it('reports a change to a source someone else renamed', () => {
    const theirs = applyOp(base(), { type: 'renameSource', from: 'Savings', to: 'Emergency fund' }).data;
    const r = replayOps(theirs, [{ type: 'updateSource', idSource: 'Savings', patch: { isPaused: true } }]);
    expect(r).toMatchObject({ data: theirs, kept: [], dropped: [expect.stringMatching(/source.*no longer there/)] });
  });

  it('drops a replace-everything op rather than wiping the other edits', () => {
    const r = replayOps(base(), [{ type: 'replaceAll', data: { facts: [], refSources: [], goals: [] } }]);
    expect(r.dropped).toEqual([REPLACE_DROPPED]);
    expect(r.kept).toEqual([]);
    expect(r.data).toEqual(base());
  });

  it('keeps a goal archived by the partner archived', () => {
    const theirs = applyOp(base(), { type: 'archiveGoal', id: 'g1', archivedAt: '2026-09-29T00:00:00Z' }).data;
    const r = replayOps(theirs, [{ type: 'archiveGoal', id: 'g1', archivedAt: '2026-09-30T00:00:00Z' }]);
    expect(r.data?.goals[0].archivedAt).toBe('2026-09-29T00:00:00Z');
    expect(r.dropped).toEqual([]);
  });
});
