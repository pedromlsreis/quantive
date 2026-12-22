import { afterEach, describe, it, expect, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { parsePortfolioExcel } from '@/lib/dataProcessor';

/** Build a workbook from an arbitrary list of [sheetName, rows] pairs. */
async function workbookOf(...sheets: [string, unknown[][]][]): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of sheets) {
    const ws = wb.addWorksheet(name);
    rows.forEach((row) => ws.addRow(row));
  }
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}

const REF: unknown[][] = [
  ['ID_SOURCE', 'VOLAT_TYPE', 'TRANSFERABLE_IN_DAYS'],
  ['Savings', 'Non-Volatile', true],
];

describe('parsePortfolioExcel — value coercion', () => {
  it('preserves a negative SOURCE_VL (liability row)', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Mortgage', -250_000]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0].sourceVl).toBe(-250_000);
  });

  it('keeps a zero SOURCE_VL rather than filtering it out', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Cash', 0]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0].sourceVl).toBe(0);
  });

  // Value: protects=an amount stored as text is imported with its value; fails_when=only Number() reads it, so the row is dropped without a word;
  // why_new=the tests above use number cells; seam=none; no_claim=rows no number can be read from, which are still skipped
  it.each([['1234,56', 1234.56], ['1.234,56', 1234.56], ['1234.567', 1234.567], ['-12,5', -12.5]])('reads the text amount %s', async (text, value) => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', text], [new Date(2024, 0, 1), 'ETF', 1]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts.map((f) => f.sourceVl)).toEqual([value, 1]);
  });
});

describe('parsePortfolioExcel — date parsing', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('parses an Excel serial-number date (1900 system)', async () => {
    // 45292 is the Excel serial for 2024-01-01.
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [45292, 'Savings', 1000]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts[0].date).toEqual(new Date(2024, 0, 1));
  });

  it('parses an ISO date string', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], ['2024-03-15', 'Savings', 1000]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts[0].date).toEqual(new Date(2024, 2, 15));
  });

  // Value: protects=an imported balance lands on the day the sheet says, where an entry for that day replaces it;
  // fails_when=a day is kept as UTC midnight: the evening before in the Americas, and beside the day's own entry elsewhere;
  // why_new=the two tests above can't tell on a machine that runs in UTC, as CI does; seam=none; no_claim=days an older version stored (portfolioOps.test.ts)
  it.each(['America/New_York', 'Europe/Berlin', 'Asia/Tokyo', 'UTC'])('keeps the day the sheet says in %s', async (zone) => {
    vi.stubEnv('TZ', zone);
    const buf = await workbookOf(
      ['facts', [
        ['DATE', 'ID_SOURCE', 'SOURCE_VL'],
        [new Date(Date.UTC(2026, 0, 15)), 'Cell', 1], ['2026-01-15', 'Text', 2], [46037, 'Serial', 3],
      ]],
      ['ref', REF],
    );
    const { facts } = await parsePortfolioExcel(buf);
    expect(facts.map((f) => f.date)).toEqual(Array(3).fill(new Date(2026, 0, 15)));
  });

  // Value: protects=a file exported by an older version, which wrote local midnight as a time, still imports on the right day;
  // fails_when=every date is read by its UTC day, which is the day before east of UTC;
  // why_new=the test above has whole days only; seam=none; no_claim=a file exported in one zone and imported in another
  it('reads a local midnight an older export wrote as that day', async () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    const buf = await workbookOf(['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2026, 0, 15), 'Savings', 1]]], ['ref', REF]);
    expect((await parsePortfolioExcel(buf)).facts[0].date).toEqual(new Date(2026, 0, 15));
  });

  // Value: protects=a cell with a time stays on its day; fails_when=its clock time, which Excel stores without a zone, is read as UTC;
  // why_new=the tests above have no time of day; seam=none; no_claim=a time equal to this zone's UTC offset, which an older export wrote for midnight
  it.each(['America/Los_Angeles', 'Asia/Tokyo', 'UTC'])('keeps the clock time of a cell in %s', async (zone) => {
    vi.stubEnv('TZ', zone);
    const cells = [new Date(Date.UTC(2026, 0, 15, 3)), new Date(Date.UTC(2026, 0, 15, 20, 30))];
    const buf = await workbookOf(['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], ...cells.map((d) => [d, 'Savings', 1])]], ['ref', REF]);
    expect((await parsePortfolioExcel(buf)).facts.map((f) => f.date)).toEqual([new Date(2026, 0, 15, 3), new Date(2026, 0, 15, 20, 30)]);
  });
});

describe('parsePortfolioExcel — CURRENCY column', () => {
  it('reads a CURRENCY column into the fact', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL', 'CURRENCY'], [new Date(2024, 0, 1), 'Brokerage', 1000, 'USD']]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts[0].currency).toBe('USD');
  });

  it('defaults to EUR when the CURRENCY cell is blank or unrecognised', async () => {
    const buf = await workbookOf(
      ['facts', [
        ['DATE', 'ID_SOURCE', 'SOURCE_VL', 'CURRENCY'],
        [new Date(2024, 0, 1), 'A', 1000, ''],
        [new Date(2024, 0, 2), 'B', 2000, 'XYZ'],
      ]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts[0].currency).toBe('EUR');
    expect(result.facts[1].currency).toBe('EUR');
  });

  it('defaults to EUR when there is no CURRENCY column (legacy template)', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'A', 1000]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts[0].currency).toBe('EUR');
  });
});

describe('parsePortfolioExcel — sheet resolution', () => {
  it('parses a single-sheet workbook (facts only, no ref sheet)', async () => {
    const buf = await workbookOf(
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', 1000]]],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts).toHaveLength(1);
    expect(result.refSources.map((s) => s.idSource)).toEqual(['Savings']);
  });

  // Value: protects=every imported source can be seen and edited on Sources; fails_when=sources come from the ref sheet alone;
  // why_new=the test above looks at the entries only; seam=none; no_claim=how Sources shows them
  it('adds a source the ref sheet leaves out', async () => {
    const facts: unknown[][] = [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', 1], [new Date(2024, 0, 1), 'ETF ', 2], [new Date(2024, 1, 1), 'ETF', 3]];
    const result = await parsePortfolioExcel(await workbookOf(['facts', facts], ['ref', REF]));
    expect(result.refSources).toEqual([
      { idSource: 'Savings', volatType: 'Non-Volatile', transferableInDays: true },
      { idSource: 'ETF', volatType: 'Unknown', transferableInDays: false },
    ]);
  });

  // Value: protects=a volatility left blank, as the template suggests, shows as not set; fails_when=the empty cell is stored as the text "undefined";
  // why_new=every ref row above has one; seam=none; no_claim=how Sources asks for it
  it('reads a blank volatility as Unknown', async () => {
    const facts: unknown[][] = [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', 1]];
    const result = await parsePortfolioExcel(await workbookOf(['facts', facts], ['ref', [REF[0], ['Savings', null, true]]]));
    expect(result.refSources).toEqual([{ idSource: 'Savings', volatType: 'Unknown', transferableInDays: true }]);
  });

  // Value: protects=rows after a blank line are imported; fails_when=the sheet is read up to its number of filled rows;
  // why_new=no test had a blank row; seam=none; no_claim=a blank row inside the ref table, which ends it
  it('reads the rows after a blank one', async () => {
    const facts: unknown[][] = [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', 1], [], [new Date(2024, 1, 1), 'Savings', 2]];
    const result = await parsePortfolioExcel(await workbookOf(['facts', facts], ['ref', REF]));
    expect(result.facts.map((f) => f.sourceVl)).toEqual([1, 2]);
  });

  it('finds sheets by name when facts is not the first sheet (leading "Read me" tab)', async () => {
    const buf = await workbookOf(
      ['Read me', [['Welcome to the template']]],
      ['facts', [['DATE', 'ID_SOURCE', 'SOURCE_VL'], [new Date(2024, 0, 1), 'Savings', 1000]]],
      ['ref', REF],
    );
    const result = await parsePortfolioExcel(buf);
    expect(result.facts).toHaveLength(1);
    expect(result.refSources).toHaveLength(1);
  });

  it('throws when the workbook has no sheets', async () => {
    const wb = new ExcelJS.Workbook();
    const buf = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
    await expect(parsePortfolioExcel(buf)).rejects.toThrow();
  });
});
