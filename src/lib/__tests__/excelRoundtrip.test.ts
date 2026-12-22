/**
 * Round-trip tests: exporter output must parse back to the same data via
 * the parser. Catches subtle drift between the two halves (header naming,
 * cell formatting, sheet-name conventions) that unit tests on either side
 * alone would miss.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { buildPortfolioCsv, buildPortfolioWorkbook } from '@/lib/exporter';
import { buildTemplateWorkbook } from '@/lib/templateGenerator';
import { parsePortfolioExcel } from '@/lib/dataProcessor';
import type { PortfolioData } from '@/lib/types';

const sample: PortfolioData = {
  facts: [
    { date: new Date(2024, 0, 1), idSource: 'Savings', sourceVl: 10000, currency: 'EUR' },
    { date: new Date(2024, 1, 1), idSource: 'Savings', sourceVl: 10500.55, currency: 'EUR' },
    { date: new Date(2024, 0, 1), idSource: 'ETF World', sourceVl: 25000, currency: 'USD' },
    { date: new Date(2024, 5, 15), idSource: 'ETF World', sourceVl: 27300.75, currency: 'USD' },
  ],
  refSources: [
    { idSource: 'Savings', volatType: 'Non-Volatile', transferableInDays: true },
    { idSource: 'ETF World', volatType: 'Volatile', transferableInDays: false },
  ],
  goals: [],
};

/** The DATE cells of the facts sheet as stored, in UTC: what Excel shows. */
async function dateCells(buf: ArrayBuffer): Promise<string[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb.getWorksheet('facts').getColumn(1).values.filter((v) => v instanceof Date).map((v) => (v as Date).toISOString());
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('Excel round-trip: export → parse', () => {
  it('preserves all fact rows', async () => {
    const buf = await buildPortfolioWorkbook(sample);
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts).toHaveLength(sample.facts.length);
  });

  it('preserves fact values byte-equivalently (date, idSource, sourceVl, currency)', async () => {
    const buf = await buildPortfolioWorkbook(sample);
    const parsed = await parsePortfolioExcel(buf);
    parsed.facts.forEach((f, i) => {
      const expected = sample.facts[i];
      expect(f.idSource).toBe(expected.idSource);
      expect(f.sourceVl).toBeCloseTo(expected.sourceVl, 6);
      expect(f.date.getTime()).toBe(expected.date.getTime());
      expect(f.currency).toBe(expected.currency);
    });
  });

  // Value: protects=a spreadsheet opened in Excel shows the day of each entry, and importing it brings the same day back;
  // fails_when=a local midnight is written as its UTC time, which Excel shows as the evening before east of UTC;
  // why_new=the round trip above undoes the shift it wrote; seam=none; no_claim=how Excel itself draws the cell (cell value only)
  it.each(['Europe/Berlin', 'America/New_York'])('writes the day of each entry in %s', async (zone) => {
    vi.stubEnv('TZ', zone);
    const facts = [{ date: new Date(2026, 0, 15), idSource: 'Savings', sourceVl: 1, currency: 'EUR' as const }];
    const exported = await buildPortfolioWorkbook({ ...sample, facts });
    expect(await dateCells(exported)).toEqual(['2026-01-15T00:00:00.000Z']);
    expect((await parsePortfolioExcel(exported)).facts).toEqual(facts);
    expect(await dateCells(await buildTemplateWorkbook())).toEqual([
      '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', '2024-02-01T00:00:00.000Z', '2024-02-01T00:00:00.000Z',
    ]);
  });

  // Value: protects=a day an older version stored twice (the import at UTC midnight, an entry at local midnight) isn't added up when its export is imported;
  // fails_when=both rows are written under the one day;
  // why_new=every other fact here is alone on its day and source; seam=none; no_claim=which of the two is right: the app counts the later one
  it('writes only the value that counts for a day stored at two times', async () => {
    const at = (hour: number, sourceVl: number) => ({ date: new Date(2026, 0, 15, hour), idSource: 'Savings', sourceVl, currency: 'EUR' as const });
    const { facts } = await parsePortfolioExcel(await buildPortfolioWorkbook({ ...sample, facts: [at(1, 100), at(0, 200)] }));
    expect(facts).toMatchObject([{ date: new Date(2026, 0, 15), sourceVl: 100 }]);
  });

  // Value: protects=a sheet imported by an older version is exported on the days it said, in Excel and CSV; fails_when=its UTC midnight is read as a local time, the evening before in the Americas;
  // why_new=the zone tests above start from local midnight; seam=none; no_claim=none
  it('exports an old import on its own days in the Americas', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    const data = { ...sample, facts: ['2026-01-01', '2026-02-01'].map((d) => ({ ...sample.facts[0], date: new Date(d) })) };
    expect(await dateCells(await buildPortfolioWorkbook(data))).toEqual(['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']);
    expect(buildPortfolioCsv(data).match(/^2026-\d\d-\d\d/gm)).toEqual(['2026-01-01', '2026-02-01']);
  });

  // Value: protects=an export holds every source; fails_when=a day stored at two times is written at its later one only, whatever each time holds;
  // why_new=the two-times test above has the same source at both; seam=none; no_claim=which value counts for a source stored at both
  it('exports a source stored at the earlier time of its day', async () => {
    const at = (hour: number, idSource: string, sourceVl: number) => ({ date: new Date(2026, 0, 15, hour), idSource, sourceVl, currency: 'EUR' as const });
    const buf = await buildPortfolioWorkbook({ ...sample, facts: [at(1, 'Savings', 100), at(0, 'Savings', 200), at(0, 'Cash', 50), at(9, 'Gold', 7)] });
    const { facts } = await parsePortfolioExcel(buf);
    expect(facts.map((f) => `${f.idSource}=${f.sourceVl}`)).toEqual(['Savings=100', 'Cash=50', 'Gold=7']);
  });

  it('defaults missing CURRENCY column to EUR (back-compat with pre-multi-currency files)', async () => {
    // Hand-built workbook with the original 3-column shape — no CURRENCY column.
    const ExcelJS = await import('exceljs');
    const wb = new ExcelJS.default.Workbook();
    const sheet = wb.addWorksheet('facts');
    sheet.columns = [
      { header: 'DATE', key: 'date', width: 14 },
      { header: 'ID_SOURCE', key: 'idSource', width: 20 },
      { header: 'SOURCE_VL', key: 'sourceVl', width: 14 },
    ];
    sheet.addRow({ date: new Date(2024, 0, 1), idSource: 'Legacy', sourceVl: 5000 });
    const buf = await wb.xlsx.writeBuffer() as ArrayBuffer;
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts).toHaveLength(1);
    expect(parsed.facts[0].currency).toBe('EUR');
  });

  it('preserves all refSources with boolean-typed transferableInDays', async () => {
    const buf = await buildPortfolioWorkbook(sample);
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.refSources).toEqual(sample.refSources);
    parsed.refSources.forEach(r => {
      expect(typeof r.transferableInDays).toBe('boolean');
    });
  });

  it('handles fractional currency values', async () => {
    const data: PortfolioData = {
      facts: [
        { date: new Date(2024, 0, 1), idSource: 'X', sourceVl: 1234.56, currency: 'EUR' },
      ],
      refSources: [
        { idSource: 'X', volatType: 'Volatile', transferableInDays: true },
      ],
      goals: [],
    };
    const buf = await buildPortfolioWorkbook(data);
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts[0].sourceVl).toBeCloseTo(1234.56, 6);
  });

  it('handles unicode in idSource (accents, CJK, emoji)', async () => {
    const data: PortfolioData = {
      facts: [
        { date: new Date(2024, 0, 1), idSource: 'Caixa Geral 💰', sourceVl: 100, currency: 'EUR' },
        { date: new Date(2024, 0, 1), idSource: 'Crédit Agricole', sourceVl: 200, currency: 'EUR' },
        { date: new Date(2024, 0, 1), idSource: '日本株式', sourceVl: 300, currency: 'EUR' },
      ],
      refSources: [
        { idSource: 'Caixa Geral 💰', volatType: 'Non-Volatile', transferableInDays: true },
        { idSource: 'Crédit Agricole', volatType: 'Non-Volatile', transferableInDays: true },
        { idSource: '日本株式', volatType: 'Volatile', transferableInDays: true },
      ],
      goals: [],
    };
    const buf = await buildPortfolioWorkbook(data);
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts.map(f => f.idSource)).toEqual(data.facts.map(f => f.idSource));
    expect(parsed.refSources.map(r => r.idSource)).toEqual(data.refSources.map(r => r.idSource));
  });

  it('handles empty refSources', async () => {
    const data: PortfolioData = {
      facts: [
        { date: new Date(2024, 0, 1), idSource: 'X', sourceVl: 100, currency: 'EUR' },
      ],
      refSources: [],
      goals: [],
    };
    const buf = await buildPortfolioWorkbook(data);
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts).toHaveLength(1);
    expect(parsed.refSources).toEqual([{ idSource: 'X', volatType: 'Unknown', transferableInDays: false }]);
  });

  it('handles a large dataset (1000 fact rows)', async () => {
    const facts = Array.from({ length: 1000 }, (_, i) => ({
      date: new Date(2024, 0, 1 + (i % 28)),
      idSource: `Source ${i % 10}`,
      sourceVl: 100 + i * 1.5,
      currency: 'EUR' as const,
    }));
    const refSources = Array.from({ length: 10 }, (_, i) => ({
      idSource: `Source ${i}`,
      volatType: i % 2 === 0 ? 'Non-Volatile' : 'Volatile',
      transferableInDays: i % 3 === 0,
    }));
    const buf = await buildPortfolioWorkbook({ facts, refSources, goals: [] });
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts).toHaveLength(1000);
    expect(parsed.refSources).toHaveLength(10);
    expect(parsed.facts[999].sourceVl).toBeCloseTo(100 + 999 * 1.5, 6);
  });
});

describe('Excel round-trip: template → parse', () => {
  it('the bundled template parses without error and yields valid sample data', async () => {
    const buf = await buildTemplateWorkbook();
    const parsed = await parsePortfolioExcel(buf);
    expect(parsed.facts.length).toBeGreaterThan(0);
    expect(parsed.refSources.length).toBeGreaterThan(0);
    parsed.facts.forEach(f => {
      expect(f.idSource).toBeTruthy();
      expect(Number.isFinite(f.sourceVl)).toBe(true);
      expect(f.date.getTime()).not.toBeNaN();
    });
  });
});
