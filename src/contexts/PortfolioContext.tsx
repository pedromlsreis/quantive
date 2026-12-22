import React, { createContext, useContext, useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { PortfolioData, EnrichedFact, FilterState, Snapshot, KPIData, FactRow, RefSource, Goal } from '@/lib/types';
import { generateMockData } from '@/lib/mockData';
import { toast } from 'sonner';
import { formatDate } from '@/lib/formatters';
import { analytics } from '@/lib/analytics';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './AuthContext';
import { useKeySession } from './KeySessionContext';
import { devPlanOverride } from '@/hooks/useEntitlements';
import { planHas, resolvePlanForStatus } from '@/lib/billing/plans';
import { sanitizeSourceName } from '@/lib/utils';
import {
  attemptCloudSync,
  decodeSnapshot,
  isTransientError,
  upsertEncryptedSnapshot,
  type PersonalSnapshot,
  type SnapshotRow,
} from '@/lib/cloudSync';
import {
  ALL_PORTFOLIOS_ID,
  ALL_PORTFOLIOS_NAME,
  DEFAULT_SHARE,
  coerceShares,
  combinePortfolios,
  factTimeBounds,
  shareOf,
  withDistinctNames,
  type PortfolioPart,
  type PortfolioShares,
} from '@/lib/allPortfolios';
import { useCurrency, type CurrencyCode } from './CurrencyContext';
import { useFxRates } from '@/hooks/useFxRates';
import { coerceCurrency } from '@/lib/fxConvert';
import { clearAttribution } from '@/lib/analytics';
import {
  MAX_EXTRA_PORTFOLIOS,
  PERSONAL_PORTFOLIO_ID,
  PERSONAL_PORTFOLIO_NAME,
  PortfolioLimitError,
  createPortfolio as createPortfolioRemote,
  deletePortfolio as deletePortfolioRemote,
  fetchPortfolio,
  listPortfolios,
  openRevision,
  portfolioNameTaken,
  rotatePortfolioKey,
  sanitizePortfolioName,
  savePortfolio,
  type ExtraPortfolioMeta,
  type LoadedPortfolio,
  type SaveOutcome,
} from '@/lib/portfolios';
import {
  applyOp,
  type GoalPatch,
  type NewEntry,
  type OpResult,
  type PortfolioOp,
  type SourcePatch,
} from '@/lib/portfolioOps';
import { PortfolioSync, type RotateOutcome, type SyncDoc, type SyncState } from '@/lib/portfolioSync';
import { removeMember } from '@/lib/portfolioSharing';

const STORAGE_KEY = 'portfolio-data';
// No longer written; older versions kept it, so the watcher still clears it.
const MOCK_FLAG_KEY = 'portfolio-data-is-mock';
// Per-user / cross-user client caches wiped by the user-id watcher on
// sign-out and account-switch. Mirrors the encryption.md §8.3 contract:
// nothing user-tied survives an identity transition in this browser.
const ADD_MEASUREMENT_DRAFT_KEY = 'add-measurement-draft';
const CUSTOM_MILESTONES_KEY = 'portfolio-custom-milestones';
const RECOVERY_OFFERED_PREFIX = 'recovery-offered:';
const ONBOARDING_DISMISSED_PREFIX = 'onboarding-dismissed:';
// The portfolio a signed-in user last had open. Holds an id, not data, but
// it is keyed to the user, so the watcher wipes it like the others.
const ACTIVE_PORTFOLIO_PREFIX = 'active-portfolio:';

function readActivePortfolioId(userId: string): string | null {
  try { return localStorage.getItem(`${ACTIVE_PORTFOLIO_PREFIX}${userId}`); } catch { return null; }
}

function writeActivePortfolioId(userId: string, portfolioId: string): void {
  try { localStorage.setItem(`${ACTIVE_PORTFOLIO_PREFIX}${userId}`, portfolioId); } catch { /* storage unavailable */ }
}

// How often returning to the tab may refetch an extra portfolio.
const FOCUS_REFRESH_INTERVAL_MS = 15_000;

/**
 * Why the portfolio on screen takes no edits. Without Family an extra
 * portfolio stays readable and exportable as CSV: an owned one needs the
 * owner's own plan ('needs_family'), a joined one needs the owner's plan to
 * still cover this partner ('owner_needs_family'). Client-side, like every
 * plan gate; the server blocks new invites (has_family). The "All portfolios"
 * view adds portfolios up, so no edit has a single place to go
 * ('all_portfolios').
 */
export type ReadOnlyReason = 'needs_family' | 'owner_needs_family' | 'all_portfolios';

/** What the signed-in user's plan allows, or null until check-subscription answers. */
type FamilyAccess = { userId: string; ownsFamily: boolean; coveredAsPartner: boolean } | null;

function readOnlyReason(meta: ExtraPortfolioMeta | undefined, access: FamilyAccess): ReadOnlyReason | null {
  if (!meta || !access) return null;
  if (meta.ownerId === access.userId) return access.ownsFamily ? null : 'needs_family';
  return access.coveredAsPartner ? null : 'owner_needs_family';
}

export const READ_ONLY_MESSAGES: Record<ReadOnlyReason, string> = {
  needs_family: 'Editing this portfolio needs the Family plan. You can still view it and export it as CSV.',
  owner_needs_family: "The Family plan that shares this portfolio has ended, so it's read-only. You can still view it and export it as CSV.",
  all_portfolios: 'This view adds up your share of each portfolio. To add an entry or change anything, open the portfolio it belongs to.',
};

const PERSONAL_LOAD_FAILED_MESSAGE =
  "Couldn't load your personal portfolio, so changes are paused to keep your saved history safe. Reload the page to try again.";

/** An extra-portfolio write needs keys that a lock has zeroed. */
class PortfolioLockedError extends Error {
  constructor() {
    super('portfolio keys are locked');
    this.name = 'PortfolioLockedError';
  }
}

/**
 * Safely parse a date value, returning null for invalid dates.
 * Prevents silent NaN dates from cloud/localStorage.
 */
function safeDate(val: unknown): Date | null {
  // Extra portfolios store calendar days (portfolios.ts encodeContent), which
  // `new Date` would read as UTC midnight.
  const day = typeof val === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(val) : null;
  const d = day
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    : val instanceof Date ? val : new Date(val as string | number);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Parse date and warn on invalid — returns Date or null.
 */
function safeDateWithWarning(val: unknown, context: string, index: number): Date | null {
  const d = safeDate(val);
  if (!d) {
    console.debug(`[${context}] Skipping fact #${index}: invalid date "${String(val)}"`);
  }
  return d;
}

/** The shape we expect a snapshot's parsed JSON to have. Validated lazily — facts/refSources are arrays of unknown until normalised. */
type RawCloudPortfolio = {
  facts: Array<Record<string, unknown>>;
  refSources: RefSource[];
  /** Optional in legacy blobs — see `coerceGoals` for normalisation. */
  goals?: unknown;
  /** Personal blob only: shares of extra portfolios, see `coerceShares`. */
  portfolioShares?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Any object, even plain JSON, can make String(), Number() and new Date() throw
// (a "toString" key that isn't a function), so only primitives reach them.
const isPrimitive = (value: unknown): boolean => value === null || typeof value !== 'object';

/**
 * Defensive normaliser for the goals array on a freshly-decoded snapshot.
 * Treats anything malformed as an empty list rather than throwing, so a
 * single corrupt goal entry can't black-hole the whole portfolio load.
 */
function coerceGoals(value: unknown): Goal[] {
  if (!Array.isArray(value)) return [];
  const out: Goal[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (!isPrimitive(r.targetAmount) || !isPrimitive(r.targetCurrency)) continue;
    const id = typeof r.id === 'string' ? r.id : null;
    const name = typeof r.name === 'string' ? r.name : null;
    const targetAmount = typeof r.targetAmount === 'number' ? r.targetAmount : Number(r.targetAmount);
    const targetCurrency = coerceCurrency(r.targetCurrency);
    const targetDate = typeof r.targetDate === 'string' ? r.targetDate : null;
    const createdAt = typeof r.createdAt === 'string' ? r.createdAt : null;
    if (!id || !name || !targetDate || !createdAt) continue;
    if (!Number.isFinite(targetAmount)) continue;
    const archivedAt = typeof r.archivedAt === 'string' ? r.archivedAt : undefined;
    out.push({ id, name, targetAmount, targetCurrency, targetDate, createdAt, archivedAt });
  }
  return out;
}

/**
 * A source as pages read it: name, volatility and category as text, flags as
 * booleans (pages test them for truth, so a string "false" would count as
 * set). One without a name is dropped; another field of the wrong type falls
 * back to what a missing one means, so the source keeps its settings.
 */
function coerceRefSource(value: unknown): RefSource | null {
  if (!isRecord(value) || typeof value.idSource !== 'string') return null;
  return {
    ...value,
    idSource: value.idSource,
    volatType: typeof value.volatType === 'string' ? value.volatType : 'Unknown',
    transferableInDays: typeof value.transferableInDays === 'boolean' ? value.transferableInDays : false,
    category: typeof value.category === 'string' ? value.category : undefined,
    isPaused: typeof value.isPaused === 'boolean' ? value.isPaused : undefined,
  } as RefSource;
}

/**
 * Validated facts, sources and goals from a decoded blob. Facts with an
 * invalid date are dropped and counted. A shared portfolio's blob comes from
 * another member's client, so an entry or field of the wrong type is dropped
 * or replaced before anything reads it: a single one would otherwise stop the
 * whole load.
 */
function normalisePortfolio(raw: Partial<RawCloudPortfolio>, context: string): { data: PortfolioData; skipped: number } {
  const rawFacts = Array.isArray(raw.facts) ? raw.facts : [];
  const facts = rawFacts
    .map((f: unknown, i): FactRow | null => {
      if (!isRecord(f) || ![f.date, f.idSource, f.sourceVl, f.currency].every(isPrimitive)) return null;
      const date = safeDateWithWarning(f.date, context, i);
      if (!date) return null;
      return {
        date,
        idSource: String(f.idSource ?? ''),
        sourceVl: Number(f.sourceVl ?? 0),
        currency: coerceCurrency(f.currency),
      };
    })
    .filter((f): f is FactRow => f !== null);
  return {
    data: {
      facts,
      refSources: Array.isArray(raw.refSources)
        ? (raw.refSources as unknown[]).map(coerceRefSource).filter((s): s is RefSource => s !== null)
        : [],
      goals: coerceGoals(raw.goals),
    },
    skipped: rawFacts.length - facts.length,
  };
}

/** Null when a portfolio holds nothing at all. Goals and sources count: they can exist without entries, and a save writes the whole portfolio. */
function nullIfEmpty(data: PortfolioData): PortfolioData | null {
  const empty = data.facts.length === 0 && data.refSources.length === 0 && data.goals.length === 0;
  return empty ? null : data;
}

/** An extra portfolio's content, or null while it is still empty. */
function extraPortfolioData(content: Record<string, unknown>): PortfolioData | null {
  return nullIfEmpty(normalisePortfolio(content as Partial<RawCloudPortfolio>, 'portfolio-load').data);
}

/** A guest's own portfolio from this browser, or null when there is none to read. */
function readGuestData(): PortfolioData | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored ? nullIfEmpty(normalisePortfolio(JSON.parse(stored) as Partial<RawCloudPortfolio>, 'local-cache').data) : null;
  } catch (e) {
    console.error('Failed to load cached data:', e);
    return null;
  }
}

export type SyncStatus = 'idle' | 'syncing' | 'error' | 'synced';

/** `refused`: the portfolio took no edit at all (read-only, still loading, or failed to load), as opposed to one that changed nothing. */
type EditResult = OpResult & { refused?: true };

/** Whether what the user typed is in the portfolio now, a change to nothing included. When not, a toast has said why. */
const wasKept = (result: EditResult): boolean => !result.refused && !result.rejection;

interface PortfolioContextType {
  data: PortfolioData | null;
  enrichedFacts: EnrichedFact[];
  filters: FilterState;
  updateFilters: (partial: Partial<FilterState>) => void;
  snapshots: Snapshot[];
  kpis: KPIData;
  allSources: string[];
  allVolatTypes: string[];
  dateRange: [Date, Date] | null;
  loadFile: (file: File) => Promise<void>;
  loadMockData: () => void;
  /** Closes the demo and shows the user's own portfolio again, if they have one. */
  leaveDemo: () => void;
  /** False when the portfolio refused the entry (a toast says why), so the caller keeps what was typed. */
  addMeasurement: (entries: NewEntry[], opts?: { date?: Date }) => boolean;
  /**
   * Patch the value and/or currency of a single measurement, identified by
   * its (date, idSource) composite key. If multiple facts share the key
   * (legacy duplicates from spreadsheet imports), all matches are updated
   * to the same patched values — they were already indistinguishable.
   * Re-encrypts and syncs through the existing cloud-save path. False when
   * the portfolio refused the change or the entry is gone (a toast says why).
   */
  updateMeasurement: (
    date: Date,
    idSource: string,
    patch: { sourceVl?: number; currency?: CurrencyCode },
  ) => boolean;
  /**
   * Hard-delete every fact matching the (date, idSource) composite key.
   * Idempotent. Re-encrypts and syncs. Does not touch refSources — a source
   * with no remaining facts stays in the metadata table; lifecycle of
   * refSources is a separate concern (see the "Rename, merge, archive
   * sources" wishlist item).
   */
  deleteMeasurement: (date: Date, idSource: string) => void;
  updateRefSource: (idSource: string, patch: SourcePatch) => void;
  /**
   * Rename a source across the portfolio. Rewrites the `refSource` entry and
   * every `fact` whose `idSource` matches, then re-encrypts and syncs. The
   * new name is run through `sanitizeSourceName` (trim, collapse whitespace,
   * 100-char cap, reject control chars). No-op if the new name resolves to
   * the same trimmed value as the current one. If a different source already
   * uses the new name (case-insensitive), the call is rejected with a toast
   * — there's no merge UI yet, and silently collapsing two sources would
   * lose user intent.
   */
  renameSource: (oldId: string, newName: string) => void;
  isLoading: boolean;
  isMockData: boolean;
  syncStatus: SyncStatus;
  retrySync: () => void;
  /** All snapshots, unaffected by date-range filter — used by NetWorthChart for its own period selector. */
  allSnapshots: Snapshot[];
  /** Maps source name → currency of that source's most recent fact. Used by the modal to default new measurements to the same currency. */
  lastCurrencyBySource: Map<string, CurrencyCode>;
  /**
   * Active (non-archived) goals, sorted by `createdAt` ascending. Stored
   * inside the encrypted portfolio blob — `[]` when there's no data yet or
   * the legacy blob has no `goals` field.
   */
  goals: Goal[];
  /** Persist a new goal. Generates the id and createdAt. Null when the portfolio refused it (a toast says why). */
  addGoal: (input: { name: string; targetAmount: number; targetCurrency: CurrencyCode; targetDate: string }) => Goal | null;
  /** Patch an existing goal in place (e.g. rename, retarget). False when the portfolio refused it or the goal is gone (a toast says why). */
  updateGoal: (id: string, patch: GoalPatch) => boolean;
  /** Soft-delete: stamps `archivedAt`. Archived goals don't surface on the goals page but stay in the blob. */
  archiveGoal: (id: string) => void;
  /**
   * The portfolio on screen: PERSONAL_PORTFOLIO_ID, the id of an extra
   * portfolio (Family), or ALL_PORTFOLIOS_ID, a read-only view adding up the
   * user's share of each one. Every read and mutation above applies to it.
   */
  activePortfolioId: string;
  activePortfolioName: string;
  /** Extra portfolios the user can open, oldest first. Empty without Family. */
  extraPortfolios: ExtraPortfolioMeta[];
  /** Accepts ALL_PORTFOLIOS_ID once there is at least one extra portfolio. */
  switchPortfolio: (portfolioId: string) => Promise<void>;
  /**
   * In the "All portfolios" view: Personal, then each extra portfolio, with
   * its content and the user's share of it. Empty in any other view.
   */
  portfolioParts: PortfolioPart[];
  /**
   * Sets the user's share of an extra portfolio, in percent (0–100), and
   * saves it in the personal portfolio's encrypted blob. Resolves false
   * (after a toast) when it couldn't be saved; the view keeps the new share.
   */
  setPortfolioShare: (portfolioId: string, share: number) => Promise<boolean>;
  /** Creates an extra portfolio and opens it. Resolves false (after a toast) on failure. */
  createPortfolio: (name: string) => Promise<boolean>;
  renamePortfolio: (portfolioId: string, name: string) => Promise<boolean>;
  /** Owner only. Deletes the portfolio and every entry in it. */
  deletePortfolio: (portfolioId: string) => Promise<boolean>;
  /** After accepting an invite: loads the joined portfolio and opens it. */
  openJoinedPortfolio: (portfolioId: string) => Promise<boolean>;
  /** Partner only. Leaves a portfolio shared with them. */
  leavePortfolio: (portfolioId: string) => Promise<boolean>;
  /** Owner only. Removes the partner and re-encrypts under a new key. */
  removePartner: (portfolioId: string, partnerId: string) => Promise<boolean>;
  /** Saves an earlier version (portfolio_revisions) as the current one. */
  restorePortfolioVersion: (portfolioId: string, revision: number) => Promise<boolean>;
  /** Why the portfolio on screen takes no edits, or null when it does. Edits are refused with a toast. */
  readOnlyReason: ReadOnlyReason | null;
}

const defaultFilters: FilterState = {
  dateRange: [null, null],
  sources: [],
  volatTypes: [],
  liquidFilter: 'all',
};

const defaultKpis: KPIData = {
  currentNetWorth: 0,
  momChange: 0,
  yoyChange: 0,
  yoyNetWorth: 0,
  sourceCount: 0,
  volatilityDataAvailable: false,
  volatilePercent: 0,
  liquidPercent: 0,
};

const NO_PARTS: PortfolioPart[] = [];

const PortfolioContext = createContext<PortfolioContextType | null>(null);

export function usePortfolio() {
  const ctx = useContext(PortfolioContext);
  if (!ctx) throw new Error('usePortfolio must be used within PortfolioProvider');
  return ctx;
}

function findClosestSnapshot(snapshots: Snapshot[], targetDate: Date, exclude?: Snapshot): Snapshot | null {
  if (snapshots.length === 0) return null;
  let closest: Snapshot | null = null;
  let minDiff = Infinity;

  for (const s of snapshots) {
    if (exclude && s.date.getTime() === exclude.date.getTime()) continue;
    const diff = Math.abs(s.date.getTime() - targetDate.getTime());
    if (diff < minDiff) {
      minDiff = diff;
      closest = s;
    }
  }

  if (!closest || minDiff > 45 * 24 * 60 * 60 * 1000) return null;
  return closest;
}

export function PortfolioProvider({ children }: { children: React.ReactNode }) {
  const { user, loading: authLoading, subscription, subscriptionChecked } = useAuth();
  const [data, setData] = useState<PortfolioData | null>(null);
  // The same value, readable synchronously: each edit applies to the latest
  // data even when several land before a render.
  const dataRef = useRef<PortfolioData | null>(null);
  const commitData = useCallback((next: PortfolioData | null) => {
    dataRef.current = next;
    setData(next);
  }, []);
  const [filters, setFilters] = useState<FilterState>(defaultFilters);
  const [isLoading, setIsLoading] = useState(false);
  // True while we're awaiting the first cloud snapshot for the current user.
  // Seeded true when a session might still resolve to an authed user (auth
  // restore in progress, or user already present at mount), so the dashboard
  // shows the skeleton on F5 instead of flashing "upload your file" before
  // cloud-load resolves. Also flipped true on guest → authed sign-in (see the
  // user-id watcher below) so stale guest preview / mock data can't leak past
  // login. The cloud-load effect clears it on success/error/no-user.
  const [isCloudLoading, setIsCloudLoading] = useState<boolean>(() => !!user || authLoading);
  const [isMockData, setIsMockData] = useState(false);
  // The ref changes at once: an edit and the guest load read it before the next render.
  const isMockDataRef = useRef(false);
  const markDemo = useCallback((on: boolean) => {
    isMockDataRef.current = on;
    setIsMockData(on);
  }, []);

  const [activePortfolioId, setActivePortfolioId] = useState<string>(PERSONAL_PORTFOLIO_ID);
  const [extraPortfolios, setExtraPortfolios] = useState<ExtraPortfolioMeta[]>([]);
  // Mirrors for callbacks that run after a render (saves, conflict reloads),
  // so they read the current portfolio rather than the one they closed over.
  const activePortfolioIdRef = useRef<string>(PERSONAL_PORTFOLIO_ID);
  const extraMetaRef = useRef(new Map<string, ExtraPortfolioMeta>());
  const syncsRef = useRef(new Map<string, PortfolioSync>());
  const switchPortfolioRef = useRef<(portfolioId: string) => Promise<void>>(async () => {});
  const queueShareWriteRef = useRef<(userId: string) => Promise<boolean>>(async () => false);
  // Bumped by every load and switch; a load that finishes after a newer one started is dropped.
  const loadSeqRef = useRef(0);
  // Each portfolio list takes a number when it starts; the newest one applied,
  // or a portfolio created here, sets listedSeqRef. A list that lands below it
  // is older than what's in memory, and its cleanup would drop portfolios
  // added since, with any edit not saved yet.
  const listSeqRef = useRef(0);
  const listedSeqRef = useRef(0);
  const goalCrossedRef = useRef<Set<string>>(new Set());

  // "All portfolios": the personal portfolio as last read for that view, and
  // the user's shares of the extra ones, read from the personal blob. Shares
  // stay null until that blob has been read, so no save writes shares unseen.
  const allPersonalRef = useRef<PortfolioData | null>(null);
  const sharesRef = useRef<PortfolioShares | null>(null);
  // Shares set in this tab and not saved yet. They win over a freshly read
  // blob, and a save writes only these over the stored ones, so a share set
  // on another device survives.
  const dirtySharesRef = useRef(new Set<string>());
  const [portfolioParts, setPortfolioParts] = useState<PortfolioPart[]>(NO_PARTS);
  // Writes of the personal blob (entry saves and share saves) run one at a
  // time, in order, so an older payload never lands over a newer one. Reads
  // for display wait for them too. Reset on user change.
  const personalWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  // Bumped on user change, so a read or share save the previous account
  // started leaves this account's state alone.
  const accountSeqRef = useRef(0);
  // Bumped by each personal save and on user change. A queued save that a
  // newer one overtook is skipped: the newer one sends the whole portfolio.
  const personalSaveSeqRef = useRef(0);
  // The newest personal save, while it has failed and nothing newer has
  // landed. Personal reopens on it, so a save that failed after the user
  // switched away isn't lost. Reset on user change.
  const unsavedPersonalRef = useRef<PortfolioData | null>(null);
  // The current load of Personal failed or couldn't decrypt the snapshot, and
  // nothing loaded is on screen. Personal then refuses edits: one would
  // overwrite the history it couldn't read. Only the load that opens Personal
  // sets or clears it, never one a newer load overtook; reset on user change.
  const personalLoadFailedRef = useRef(false);
  // The portfolio whose loaded content is on screen, empty or not. Edits to any
  // other are refused: the form listed none of its sources, and an entry
  // replaces its whole day. A failed rerun of the cloud load keeps Personal
  // editable once it has shown. Cleared by every switch.
  const shownPortfolioRef = useRef<string | null>(null);

  const enqueuePersonalWrite = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = personalWriteQueueRef.current.then(task);
    personalWriteQueueRef.current = run.catch(() => undefined);
    return run;
  }, []);

  // The shares from a freshly read personal blob, with this tab's unsaved ones
  // on top. `account` is accountSeqRef when the read started: a read the
  // previous account started is dropped.
  const adoptStoredShares = useCallback((stored: Record<string, number>, account: number) => {
    if (account !== accountSeqRef.current) return;
    const unsaved = [...dirtySharesRef.current].map((id) => [id, shareOf(sharesRef.current, id)] as const);
    sharesRef.current = { ...stored, ...Object.fromEntries(unsaved) };
  }, []);

  // The retired milestones panel stored user-set thresholds in plaintext for
  // signed-in users and nothing wiped them on tab close. Drop any leftover.
  useEffect(() => {
    try { localStorage.removeItem(CUSTOM_MILESTONES_KEY); } catch { /* storage unavailable */ }
  }, []);

  // Render-time identity guard. The useEffect-based watcher below cleans up
  // localStorage + analytics on sign-out / account-switch, but effects run
  // *after* the render commits — leaving a one-frame window where consumers
  // see the new `user` paired with the previous user's `data`. On a slow
  // mobile JS thread that window is long enough to render a stale dashboard
  // before the watcher fires. This conditional setState during render is
  // React's documented "reset state when a prop changes" pattern: when the
  // identity differs, React throws away this render and immediately re-runs
  // it with the cleared state, so the stale combination is never observable.
  const [lastSeenUserId, setLastSeenUserId] = useState<string | null>(user?.id ?? null);
  if (lastSeenUserId !== (user?.id ?? null)) {
    setLastSeenUserId(user?.id ?? null);
    dataRef.current = null;
    setData(null);
    markDemo(false);
    setFilters(defaultFilters);
    setActivePortfolioId(PERSONAL_PORTFOLIO_ID);
    setExtraPortfolios([]);
    setPortfolioParts(NO_PARTS);
    // Arm the skeleton if we're entering an authed identity (a real cloud
    // fetch is about to happen). On sign-out (user → null) we leave it false
    // so the dashboard can fall through to the file-upload empty state.
    setIsCloudLoading(user != null);
  }

  // Inline entitlement read for `history.full`. We cannot call useEntitlements
  // here because it itself depends on usePortfolio (for the demo isMockData
  // short-circuit), and PortfolioProvider's own render is the first time the
  // PortfolioContext value exists — calling useEntitlements at this site would
  // recurse into a null context. Mirrors useEntitlements semantics: demo data
  // unlocks everything, dev override wins over the real plan.
  const keySession = useKeySession();
  // Stable callbacks (useCallback with no deps), safe in dependency arrays.
  const { getDataKey, getPortfolioKey, setPortfolioKey, forgetPortfolioKey } = keySession;
  const { currency: displayCurrency } = useCurrency();
  // Each fact carries its own `currency`. We convert per fact at the rate
  // valid on its snapshot date — historical values use historical rates,
  // not today's. Missing rates surface as NaN and render as "—" via the
  // formatters.
  const { convertAt: fxConvertAt } = useFxRates();

  // Track pending cloud save when email is not yet confirmed
  const pendingCloudSaveRef = useRef<PortfolioData | null>(null);
  // Last attempted payload — held for manual retry after a sync failure
  const lastAttemptRef = useRef<PortfolioData | null>(null);
  // Monotonically increasing id; only the latest in-flight call mutates state.
  // Stops overlapping saves from clobbering each other's status.
  const requestIdRef = useRef(0);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  // Personal opened on its unsaved copy (unsavedPersonalRef): Retry resends it.
  const resumeUnsavedSave = useCallback((next: PortfolioData | null) => {
    if (!next || next !== unsavedPersonalRef.current) return;
    lastAttemptRef.current = next;
    setSyncStatus('error');
  }, []);

  const hasFullHistory = useMemo(() => {
    const override = devPlanOverride();
    const plan = override ?? resolvePlanForStatus(subscription);
    // Match useEntitlements:
    //   - dev override wins over demo unlock (Playwright Free-tier specs);
    //   - demo unlock only applies to unauthed sessions (signed-in Free users
    //     who load demo data don't get Pro entitlements over their demo view).
    if (override) return planHas(plan, 'history.full');
    if (isMockData && !user) return true;
    return planHas(plan, 'history.full');
  }, [isMockData, user, subscription]);

  // Until check-subscription answers for this user, nothing is read-only,
  // so a Family portfolio never flashes read-only while it loads.
  const familyAccess = useMemo<FamilyAccess>(() => {
    if (!user || !subscriptionChecked) return null;
    const plan = devPlanOverride() ?? resolvePlanForStatus(subscription);
    return { userId: user.id, ownsFamily: planHas(plan, 'portfolios.multiple'), coveredAsPartner: subscription.familyMember };
  }, [user, subscriptionChecked, subscription]);
  const familyAccessRef = useRef(familyAccess);
  useEffect(() => { familyAccessRef.current = familyAccess; }, [familyAccess]);
  // Refuses an edit to a read-only portfolio, with a toast. True when refused.
  const refuseReadOnly = useCallback((portfolioId: string): boolean => {
    const reason = portfolioId === ALL_PORTFOLIOS_ID
      ? 'all_portfolios'
      : readOnlyReason(extraMetaRef.current.get(portfolioId), familyAccessRef.current);
    if (reason) toast.error(READ_ONLY_MESSAGES[reason]);
    return reason !== null;
  }, []);
  const setDefaultDateRange = useCallback((parsed: PortfolioData) => {
    const bounds = factTimeBounds(parsed.facts);
    if (!bounds) return;
    const maxDate = new Date(bounds[1]);
    // Free tier: default window is the rolling 12 months. Pro: 2 years.
    const lookbackMonths = hasFullHistory ? 24 : 12;
    const defaultStart = new Date(maxDate);
    defaultStart.setMonth(defaultStart.getMonth() - lookbackMonths);
    const minDate = new Date(bounds[0]);
    setFilters(prev => ({
      ...prev,
      dateRange: [defaultStart < minDate ? minDate : defaultStart, maxDate],
    }));
  }, [hasFullHistory]);

  // Clamp the active filter when entitlements change (e.g. logout, downgrade)
  // so a previously Pro user doesn't keep seeing older data.
  useEffect(() => {
    if (hasFullHistory) return;
    const floor = new Date();
    floor.setMonth(floor.getMonth() - 12);
    floor.setHours(0, 0, 0, 0);
    setFilters(prev => {
      if (!prev.dateRange[0] || prev.dateRange[0] >= floor) return prev;
      return { ...prev, dateRange: [floor, prev.dateRange[1]] };
    });
  }, [hasFullHistory]);

  // Wipe every user-tied client cache when the auth user changes. Mirrors
  // the KeySessionContext pattern (KeySessionContext.tsx:151-161). Owning
  // the cleanup here means every sign-out path inherits it — UI surfaces
  // (ProfileMenu, RequireUnlock, SettingsPage delete-account) no longer
  // need to remember to clear anything before signOut().
  //
  // Fires on: signed-in → signed-out, account A → account B. Does NOT fire
  // on first mount or on identity-stable rerenders.
  // Outside the effect, previousUserIdRef reads as the account signed in now.
  const previousUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentUserId = user?.id ?? null;
    const previousUserId = previousUserIdRef.current;
    if (previousUserId !== null && previousUserId !== currentUserId) {
      dataRef.current = null;
      setData(null);
      markDemo(false);
      setFilters(defaultFilters);
      lastAttemptRef.current = null;
      pendingCloudSaveRef.current = null;
      // Invalidate any in-flight cloud save so its callback can't re-write status.
      requestIdRef.current += 1;
      setSyncStatus('idle');
      // Portfolio keys are zeroed by KeySessionContext; drop what refers to them.
      loadSeqRef.current += 1;
      activePortfolioIdRef.current = PERSONAL_PORTFOLIO_ID;
      extraMetaRef.current.clear();
      syncsRef.current.forEach((sync) => sync.dispose());
      syncsRef.current.clear();
      goalCrossedRef.current = new Set();
      setActivePortfolioId(PERSONAL_PORTFOLIO_ID);
      setExtraPortfolios([]);
      allPersonalRef.current = null;
      sharesRef.current = null;
      dirtySharesRef.current.clear();
      accountSeqRef.current += 1;
      personalSaveSeqRef.current += 1;
      personalWriteQueueRef.current = Promise.resolve();
      unsavedPersonalRef.current = null;
      personalLoadFailedRef.current = false;
      shownPortfolioRef.current = null;
      setPortfolioParts(NO_PARTS);
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(MOCK_FLAG_KEY);
        localStorage.removeItem(ADD_MEASUREMENT_DRAFT_KEY);
        localStorage.removeItem(CUSTOM_MILESTONES_KEY);
        localStorage.removeItem(`${RECOVERY_OFFERED_PREFIX}${previousUserId}`);
        localStorage.removeItem(`${ONBOARDING_DISMISSED_PREFIX}${previousUserId}`);
        localStorage.removeItem(`${ACTIVE_PORTFOLIO_PREFIX}${previousUserId}`);
        // Set by AuthContext's welcome-email effect; per tab, but still keyed to the previous user.
        sessionStorage.removeItem(`welcome-invoked:${previousUserId}`);
        clearAttribution();
      } catch {
        // Storage unavailable; nothing to clean up.
      }
      // Switching into another authed identity → arm the skeleton until that
      // user's cloud snapshot resolves.
      if (currentUserId !== null) setIsCloudLoading(true);
    } else if (previousUserId === null && currentUserId !== null) {
      // Guest → authed sign-in. Drop any guest preview (mock data, or a
      // localStorage cache loaded before login) so the dashboard can't render
      // it while we fetch the real cloud snapshot. Without this the user sees
      // stale numbers on every login until they F5.
      dataRef.current = null;
      setData(null);
      markDemo(false);
      setFilters(defaultFilters);
      setIsCloudLoading(true);
      // Also drop any guest-era plaintext caches that the modal/dashboard
      // could otherwise replay into the newly-authed session. The
      // identity-change branch above handles A→B and A→null; this branch
      // closes the null→A case for the same hygiene contract.
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(MOCK_FLAG_KEY);
        localStorage.removeItem(ADD_MEASUREMENT_DRAFT_KEY);
      } catch {
        // Storage unavailable; nothing to clean up.
      }
    }
    previousUserIdRef.current = currentUserId;
  }, [user?.id, markDemo]);

  // Defence-in-depth for tab-close without explicit sign-out. JS gives no
  // guarantee here, but raises the bar against another user opening the
  // browser and seeing the previous tab's plaintext cache. Guests keep
  // their cache (offline-first ergonomics); only authed-user keys go.
  useEffect(() => {
    if (!user) return;
    const handler = () => {
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(MOCK_FLAG_KEY);
        localStorage.removeItem(ADD_MEASUREMENT_DRAFT_KEY);
      } catch {
        // ignore
      }
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [user]);

  // ── Extra portfolios (Family) ───────────────────────────────────────────
  //
  // The personal portfolio keeps the portfolio_snapshots path. Extra ones are
  // listed at unlock (their names are inside the ciphertext) and each gets a
  // PortfolioSync, which queues edits as ops, saves them one write at a time
  // and replays them when a partner or another device saved first. See
  // docs/security/encryption.md §9.3, src/lib/portfolios.ts and
  // src/lib/portfolioSync.ts.

  const putExtraMeta = useCallback((meta: ExtraPortfolioMeta) => {
    extraMetaRef.current.set(meta.id, meta);
    setExtraPortfolios(Array.from(extraMetaRef.current.values()));
  }, []);

  const removeExtra = useCallback((portfolioId: string) => {
    extraMetaRef.current.delete(portfolioId);
    syncsRef.current.get(portfolioId)?.dispose();
    syncsRef.current.delete(portfolioId);
    forgetPortfolioKey(portfolioId);
    setExtraPortfolios(Array.from(extraMetaRef.current.values()));
  }, [forgetPortfolioKey]);

  // ── All portfolios ──────────────────────────────────────────────────────
  //
  // A read-only view: Personal plus every extra portfolio, each at the
  // user's share (allPortfolios.ts), shown through `data` like any portfolio
  // so every page works on the total. Built from what's in memory: the
  // personal portfolio read when the view opened, and each extra portfolio's
  // sync, which focus refreshes keep current.

  const buildAllParts = useCallback((): PortfolioPart[] => withDistinctNames([
    { id: PERSONAL_PORTFOLIO_ID, name: PERSONAL_PORTFOLIO_NAME, data: allPersonalRef.current, share: DEFAULT_SHARE },
    ...Array.from(extraMetaRef.current.values()).map((meta) => ({
      id: meta.id,
      name: meta.name,
      data: syncsRef.current.get(meta.id)?.doc.data ?? null,
      share: shareOf(sharesRef.current, meta.id),
    })),
  ]), []);

  // Shows the view again after something in it changed (a share, a
  // partner's save, a rename, a portfolio gone). No-op in any other view;
  // with no extra portfolio left there is nothing to add up, so Personal opens.
  const refreshAll = useCallback(() => {
    if (activePortfolioIdRef.current !== ALL_PORTFOLIOS_ID) return;
    if (extraMetaRef.current.size === 0) {
      void switchPortfolioRef.current(PERSONAL_PORTFOLIO_ID);
      return;
    }
    // Still opening, with the shares unread: every portfolio would count in
    // full. The switch builds the view once it has them.
    if (sharesRef.current === null) return;
    const parts = buildAllParts();
    setPortfolioParts(parts);
    const combined = combinePortfolios(parts);
    commitData(combined);
    // A partner's newer entry must fall inside the range the pages filter on.
    if (combined) setDefaultDateRange(combined);
  }, [buildAllParts, commitData, setDefaultDateRange]);

  // Keep the key already in memory unless the epoch moved forward: a save in
  // flight may still be encrypting with it, and replacing it would zero it.
  // A key from an older epoch than this tab knows is a retired one, held key
  // or not: a read from before a rotation can land after it, and a save under
  // that key would leave the portfolio unreadable at its current epoch.
  const adoptPortfolioKey = useCallback((loaded: LoadedPortfolio) => {
    const known = extraMetaRef.current.get(loaded.meta.id);
    const retired = known !== undefined && loaded.meta.keyEpoch < known.keyEpoch;
    if (retired || (getPortfolioKey(loaded.meta.id) && known?.keyEpoch === loaded.meta.keyEpoch)) {
      loaded.portfolioKey.fill(0);
    } else {
      setPortfolioKey(loaded.meta.id, loaded.portfolioKey);
    }
  }, [getPortfolioKey, setPortfolioKey]);

  const activate = useCallback((portfolioId: string) => {
    activePortfolioIdRef.current = portfolioId;
    setActivePortfolioId(portfolioId);
    if (user) writeActivePortfolioId(user.id, portfolioId);
  }, [user]);

  // null opens an empty portfolio; either way the demo is over.
  const applyLoadedData = useCallback((next: PortfolioData | null) => {
    commitData(next);
    markDemo(false);
    if (next) setDefaultDateRange(next);
  }, [commitData, markDemo, setDefaultDateRange]);

  // Fetch and decode the personal snapshot, once this tab's queued writes to it
  // have landed, so an entry saved just before a switch shows; when the newest
  // save failed, its unsaved copy instead. null when there is none or when it
  // holds nothing. Throws when the read fails or the snapshot can't be
  // decrypted (a toast says so): neither is an empty portfolio, and an edit
  // over either would overwrite the stored history. A lock during the read
  // throws PortfolioLockedError instead, with no toast: the key is gone, which
  // says nothing about the stored snapshot. Also reads the user's shares of
  // their extra portfolios from it, so the next personal save keeps them,
  // unless another account signed in during the read.
  // Authed users: cloud is the source of truth post-decode; nothing is
  // mirrored into localStorage (see encryption.md §8.6).
  const loadPersonalData = useCallback(async (userId: string): Promise<PortfolioData | null> => {
    const account = accountSeqRef.current;
    const dk = getDataKey();
    await personalWriteQueueRef.current;
    if (unsavedPersonalRef.current) return unsavedPersonalRef.current;
    const { data: rows, error } = await supabase
      .from('portfolio_snapshots')
      .select('data, encrypted_data, nonce, enc_version')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1);
    if (getDataKey() !== dk) throw new PortfolioLockedError();
    if (error) throw error;
    if (!rows || rows.length === 0) {
      adoptStoredShares({}, account);
      return null;
    }

    const row = rows[0] as unknown as SnapshotRow;
    let cloudData: RawCloudPortfolio;
    try {
      const decoded = await decodeSnapshot(row, { userId, dataKey: getDataKey() });
      cloudData = decoded.data as RawCloudPortfolio;
    } catch (e) {
      console.error('[cloud-load] failed to decode snapshot:', e);
      // A read that outlived its account fails on the next account's key, which says nothing about that account's data.
      if (account === accountSeqRef.current) toast.error("Couldn't decrypt your saved data. Sign out and back in to retry.");
      throw e;
    }
    adoptStoredShares(coerceShares(cloudData.portfolioShares), account);

    const { data: validData, skipped } = normalisePortfolio(cloudData, 'cloud-load');
    if (skipped > 0) {
      console.debug(`[cloud-load] Skipped ${skipped}/${validData.facts.length + skipped} facts with invalid dates`);
      toast.warning(`${skipped} ${skipped > 1 ? 'rows' : 'row'} had an invalid date and ${skipped > 1 ? 'were' : 'was'} skipped.`, {
        id: 'cloud-date-warning',
      });
    }
    return nullIfEmpty(validData);
  }, [getDataKey, adoptStoredShares]);

  // The personal part of "All portfolios". A failed read keeps what this tab
  // last read, like a failed extra-portfolio fetch, and says the total may be
  // off. False when the shares were never read: every portfolio would count
  // in full, so the view can't open. Also false, with no toast, when another
  // account signed in during the read: none of it is theirs. A lock during the
  // read rethrows, so the caller stops quietly: the unlock opens the view again.
  const readPersonalForAll = useCallback(async (userId: string): Promise<boolean> => {
    const account = accountSeqRef.current;
    let personal: PortfolioData | null = null;
    let failed = false;
    try {
      personal = await loadPersonalData(userId);
    } catch (e) {
      if (e instanceof PortfolioLockedError) throw e;
      console.error('[portfolios] personal read failed:', e);
      failed = true;
    }
    if (account !== accountSeqRef.current) return false;
    if (!failed) allPersonalRef.current = personal;
    if (sharesRef.current === null) {
      toast.error("Couldn't load your share of each portfolio, so All portfolios can't add them up. Try again in a moment.", {
        id: 'all-personal-read',
      });
      return false;
    }
    if (failed) {
      toast.error("Couldn't load your personal portfolio, so All portfolios may leave it out or show older figures. Open the view again to retry.", {
        id: 'all-personal-read',
      });
    }
    return true;
  }, [loadPersonalData]);

  // A lock zeroes the data key in place, so a portfolio key unwrapped after a
  // fetch's network wait may have been unwrapped with zeros, which a server
  // could have wrapped for. What a fetch brings is kept only while the key it
  // used is still the live one; otherwise its key is zeroed and the lock reported.
  const fetchUnderLiveKey = useCallback(async (userId: string, dk: Uint8Array, portfolioId: string): Promise<LoadedPortfolio | null> => {
    let loaded: LoadedPortfolio | null;
    try {
      loaded = await fetchPortfolio(supabase, userId, dk, portfolioId);
    } catch (e) {
      if (getDataKey() !== dk) throw new PortfolioLockedError();
      throw e;
    }
    if (getDataKey() !== dk) {
      loaded?.portfolioKey.fill(0);
      throw new PortfolioLockedError();
    }
    return loaded;
  }, [getDataKey]);

  // Callbacks a sync makes after renders; each reaches the current state
  // through syncHandlersRef, like the savers did before.
  const syncHandlers = useMemo(() => {
    const requireKeys = () => {
      const dk = getDataKey();
      if (!user || !dk) throw new PortfolioLockedError();
      return { userId: user.id, dk };
    };
    return {
      save: async (portfolioId: string, meta: ExtraPortfolioMeta, next: PortfolioData | null): Promise<SaveOutcome> => {
        // A lock drops every portfolio key, and the unlock's portfolio list
        // brings them back. When that list failed, fetch this one's key: the
        // tab is unlocked, so the save mustn't ask the user to unlock.
        if (!getPortfolioKey(portfolioId)) {
          const { userId, dk } = requireKeys();
          const loaded = await fetchUnderLiveKey(userId, dk, portfolioId);
          if (!loaded) return { status: 'forbidden' };
          adoptPortfolioKey(loaded);
        }
        const portfolioKey = getPortfolioKey(portfolioId);
        if (!portfolioKey) throw new PortfolioLockedError();
        return savePortfolio(supabase, { meta, portfolioKey, data: next });
      },
      rotate: async (portfolioId: string, meta: ExtraPortfolioMeta, next: PortfolioData | null): Promise<RotateOutcome> => {
        const { userId, dk } = requireKeys();
        const account = accountSeqRef.current;
        const { outcome, portfolioKey } = await rotatePortfolioKey(supabase, { meta, userId, dataKey: dk, data: next });
        // Signed out meanwhile: none of it belongs to the next session.
        if (account !== accountSeqRef.current) {
          portfolioKey?.fill(0);
          throw new PortfolioLockedError();
        }
        // Still locked: the new key mustn't outlive the lock, but a rotation that
        // went through still counts, or the unlock would re-encrypt again. The
        // unlock's list, read after the rotation, brings the key back.
        if (!getDataKey()) {
          portfolioKey?.fill(0);
          return outcome;
        }
        // Unlocked again or never locked: keep it. It was made here, not
        // unwrapped from server data, and it replaces the retired key that an
        // unlock's list read before the rotation committed may have brought.
        if (outcome.status === 'ok' && portfolioKey) setPortfolioKey(portfolioId, portfolioKey);
        return outcome;
      },
      fetch: async (portfolioId: string): Promise<SyncDoc | null> => {
        const { userId, dk } = requireKeys();
        const loaded = await fetchUnderLiveKey(userId, dk, portfolioId);
        if (!loaded) return null;
        adoptPortfolioKey(loaded);
        return { meta: loaded.meta, data: extraPortfolioData(loaded.content) };
      },
      fetchVersion: async (portfolioId: string, latest: ExtraPortfolioMeta, revision: number): Promise<SyncDoc | null> => {
        const { userId, dk } = requireKeys();
        const currentKey = getPortfolioKey(portfolioId);
        if (!currentKey) throw new PortfolioLockedError();
        try {
          const { name, content } = await openRevision(supabase, { userId, dataKey: dk, meta: latest, currentKey, revision });
          return { meta: { ...latest, name, revision }, data: extraPortfolioData(content) };
        } catch (e) {
          // A lock meanwhile zeroed the keys the version needs.
          if (getDataKey() !== dk) throw new PortfolioLockedError();
          // PostgREST's "no such row": the version, or a retired key for it, isn't kept.
          if ((e as { code?: unknown } | null)?.code === 'PGRST116') return null;
          throw e;
        }
      },
      onView: (portfolioId: string, doc: SyncDoc) => {
        putExtraMeta(doc.meta);
        refreshAll();
        if (activePortfolioIdRef.current !== portfolioId) return;
        commitData(doc.data);
        shownPortfolioRef.current = portfolioId;
        if (doc.data) setDefaultDateRange(doc.data);
      },
      onSaved: (_portfolioId: string, meta: ExtraPortfolioMeta) => putExtraMeta(meta),
      onState: (portfolioId: string, state: SyncState) => {
        if (activePortfolioIdRef.current !== portfolioId) return;
        setSyncStatus(state);
        if (state === 'synced') setTimeout(() => setSyncStatus(prev => (prev === 'synced' ? 'idle' : prev)), 2000);
      },
      onDropped: (_portfolioId: string, messages: string[]) => {
        for (const message of new Set(messages)) toast.warning(message);
      },
      onForbidden: (portfolioId: string) => {
        toast.error('You no longer have access to this portfolio.', { id: 'portfolio-forbidden' });
        if (activePortfolioIdRef.current === portfolioId) void switchPortfolioRef.current(PERSONAL_PORTFOLIO_ID);
        removeExtra(portfolioId);
        refreshAll();
      },
      onError: (portfolioId: string, error: unknown, transient: boolean) => {
        if (error instanceof PortfolioLockedError) {
          toast.info('Unlock your data to sync this change.', { id: 'sync-locked' });
          return;
        }
        console.error(`[portfolios] sync failed for ${portfolioId}:`, error);
        analytics.cloudSyncFailed({ reason: transient ? 'transient' : 'terminal' });
        if (activePortfolioIdRef.current !== portfolioId) return;
        toast.error("Couldn't sync. Your changes stay in this tab; use Retry at the top of the page.", {
          id: 'cloud-sync-error',
        });
      },
    };
  }, [user, getDataKey, getPortfolioKey, setPortfolioKey, adoptPortfolioKey, fetchUnderLiveKey, putExtraMeta, commitData, setDefaultDateRange, removeExtra, refreshAll]);

  const syncHandlersRef = useRef(syncHandlers);
  useEffect(() => { syncHandlersRef.current = syncHandlers; }, [syncHandlers]);

  // Fresh content for every extra portfolio, for the "All portfolios" view.
  // One that can't be fetched (offline, locked) keeps what's in memory; one
  // the user lost access to goes. A sync mid-write is skipped: that write
  // rebases on its own.
  const refreshExtras = useCallback(async () => {
    const handlers = syncHandlersRef.current;
    await Promise.all(Array.from(syncsRef.current.entries()).map(async ([portfolioId, sync]) => {
      if (!sync.settled) return;
      try {
        const latest = await handlers.fetch(portfolioId);
        if (!latest) {
          handlers.onForbidden(portfolioId);
          return;
        }
        const current = sync.doc.meta;
        if (latest.meta.revision === current.revision && latest.meta.keyEpoch === current.keyEpoch) return;
        if (sync.adopt(latest)) putExtraMeta(sync.doc.meta);
      } catch {
        // Offline or locked: the view keeps what it has.
      }
    }));
  }, [putExtraMeta]);

  // The sync for a loaded portfolio: created on first sight, otherwise given
  // the fresher stored version (ignored while it's mid-write).
  const ensureSync = useCallback((loaded: LoadedPortfolio): PortfolioSync => {
    const portfolioId = loaded.meta.id;
    const doc: SyncDoc = { meta: loaded.meta, data: extraPortfolioData(loaded.content) };
    const existing = syncsRef.current.get(portfolioId);
    if (existing) {
      existing.adopt(doc);
      return existing;
    }
    const h = () => syncHandlersRef.current;
    const sync = new PortfolioSync(doc, {
      save: (meta, next) => h().save(portfolioId, meta, next),
      rotate: (meta, next) => h().rotate(portfolioId, meta, next),
      fetch: () => h().fetch(portfolioId),
      fetchVersion: (latest, revision) => h().fetchVersion(portfolioId, latest, revision),
      onView: (view) => h().onView(portfolioId, view),
      onSaved: (meta) => h().onSaved(portfolioId, meta),
      onState: (state) => h().onState(portfolioId, state),
      onDropped: (messages) => h().onDropped(portfolioId, messages),
      onForbidden: () => h().onForbidden(portfolioId),
      onError: (error, transient) => h().onError(portfolioId, error, transient),
      delay: (ms) => new Promise(r => setTimeout(r, ms)),
    });
    syncsRef.current.set(portfolioId, sync);
    return sync;
  }, []);

  // Every extra portfolio the user can open, with keys adopted, syncs
  // attached and the list replaced. Empty without Family. Owned portfolios a
  // partner has left are re-keyed here (encryption.md §8.9). Null when the
  // list couldn't be fetched (offline, say, or before the portfolios
  // migration exists), the tab locked meanwhile, or a newer list landed
  // first: the portfolios in memory then stay as they are, their syncs still
  // holding any edit not saved yet.
  const loadExtraPortfolios = useCallback(async (userId: string): Promise<LoadedPortfolio[] | null> => {
    const dk = getDataKey();
    if (!dk) return [];
    const account = accountSeqRef.current;
    const listSeq = ++listSeqRef.current;
    let result: { loaded: LoadedPortfolio[]; failed: number } | null = null;
    try {
      result = await listPortfolios(supabase, userId, dk);
    } catch (e) {
      console.debug('[cloud-load] extra portfolios unavailable:', e);
    }
    // A list that outlived its account fails to decrypt on the zeroed key, and
    // the cleanup below would empty the next account's portfolios: drop it.
    if (account !== accountSeqRef.current) return [];
    // A lock meanwhile zeroed the key too: every portfolio would count as
    // undecryptable, and the cleanup would drop their unsaved edits.
    if (getDataKey() !== dk) return null;
    if (listSeq < listedSeqRef.current) return null;
    if (!result) return null;
    listedSeqRef.current = listSeq;
    const { loaded, failed } = result;
    if (failed > 0) {
      toast.error(
        `${failed} ${failed > 1 ? "portfolios couldn't be decrypted and are" : "portfolio couldn't be decrypted and is"} hidden.`,
        { id: 'portfolio-decrypt-error' },
      );
    }
    const listed = new Set(loaded.map((p) => p.meta.id));
    for (const id of extraMetaRef.current.keys()) {
      if (!listed.has(id)) {
        forgetPortfolioKey(id);
        syncsRef.current.get(id)?.dispose();
        syncsRef.current.delete(id);
      }
    }
    loaded.forEach(adoptPortfolioKey);
    const syncs = loaded.map(ensureSync);
    extraMetaRef.current = new Map(syncs.map((s) => [s.doc.meta.id, s.doc.meta]));
    setExtraPortfolios(syncs.map((s) => s.doc.meta));
    for (const sync of syncs) {
      const { meta } = sync.doc;
      if (meta.rotationDue && meta.ownerId === userId) void sync.requestRotation();
      else void sync.flush();
    }
    return loaded;
  }, [getDataKey, forgetPortfolioKey, adoptPortfolioKey, ensureSync]);

  const switchPortfolio = useCallback(async (portfolioId: string) => {
    // One that is open but never loaded can be picked again.
    if (!user || (portfolioId === activePortfolioIdRef.current && portfolioId === shownPortfolioRef.current)) return;
    const isAll = portfolioId === ALL_PORTFOLIOS_ID;
    // "All portfolios" needs something besides Personal to add up.
    if (isAll ? extraMetaRef.current.size === 0 : portfolioId !== PERSONAL_PORTFOLIO_ID && !extraMetaRef.current.has(portfolioId)) return;
    const dk = getDataKey();
    if (!dk) {
      toast.info('Unlock your data to switch portfolios.', { id: 'sync-locked' });
      return;
    }

    const seq = ++loadSeqRef.current;
    const previous = activePortfolioIdRef.current;
    // Reset in the same batch as the id change, so no render pairs the new
    // portfolio's name with the previous one's numbers.
    activate(portfolioId);
    commitData(null);
    markDemo(false);
    setFilters(defaultFilters);
    setSyncStatus('idle');
    lastAttemptRef.current = null;
    requestIdRef.current += 1;
    goalCrossedRef.current = new Set();
    shownPortfolioRef.current = null;
    setIsCloudLoading(true);

    // Only this switch's own Personal load may set or lift the failed-load pause.
    let openedPersonal = false;
    try {
      let next: PortfolioData | null;
      if (isAll) {
        await refreshExtras();
        // Overtaken or locked while refreshing: stop before reading Personal.
        // A read started after another account signed in would keep what it
        // finds as that account's.
        if (seq !== loadSeqRef.current || getDataKey() !== dk) return;
        const usable = await readPersonalForAll(user.id);
        // Superseded, or the last extra portfolio went while refreshing.
        if (seq !== loadSeqRef.current) return;
        if (!usable) {
          // Back where the user was, or to Personal when that portfolio just went.
          const back = previous === PERSONAL_PORTFOLIO_ID || extraMetaRef.current.has(previous) ? previous : PERSONAL_PORTFOLIO_ID;
          void switchPortfolioRef.current(back);
          return;
        }
        const parts = buildAllParts();
        setPortfolioParts(parts);
        next = combinePortfolios(parts);
        analytics.allPortfoliosOpened();
        // A share whose save failed gets another go now the view is open again.
        if (dirtySharesRef.current.size > 0) void queueShareWriteRef.current(user.id);
      } else if (portfolioId === PERSONAL_PORTFOLIO_ID) {
        openedPersonal = true;
        next = await loadPersonalData(user.id);
      } else {
        const loaded = await fetchUnderLiveKey(user.id, dk, portfolioId);
        if (loaded) {
          adoptPortfolioKey(loaded);
          const sync = ensureSync(loaded);
          putExtraMeta(sync.doc.meta);
          next = sync.doc.data;
        } else {
          toast.error('You no longer have access to this portfolio.', { id: 'portfolio-forbidden' });
          removeExtra(portfolioId);
          // Overtaken: the newer switch owns the view, so never open Personal under it.
          if (seq !== loadSeqRef.current) return;
          activate(PERSONAL_PORTFOLIO_ID);
          openedPersonal = true;
          next = await loadPersonalData(user.id);
        }
      }
      if (seq !== loadSeqRef.current) return;
      if (openedPersonal) personalLoadFailedRef.current = false;
      shownPortfolioRef.current = openedPersonal ? PERSONAL_PORTFOLIO_ID : portfolioId;
      if (next) {
        applyLoadedData(next);
        resumeUnsavedSave(next);
      }
    } catch (e) {
      console.error('[portfolios] switch failed:', e);
      // An overtaken switch says nothing: the newer one, or the next account, owns the screen.
      // Nor does one a lock interrupted, Personal included: the unlock reopens the portfolio.
      if (seq === loadSeqRef.current && !(e instanceof PortfolioLockedError)) {
        if (openedPersonal) {
          // Personal opened on nothing: refuse edits until a load succeeds.
          personalLoadFailedRef.current = true;
          toast.error(PERSONAL_LOAD_FAILED_MESSAGE, { id: 'personal-load-failed' });
        } else {
          toast.error("Couldn't open this portfolio. Try again.");
        }
      }
    } finally {
      if (seq === loadSeqRef.current) setIsCloudLoading(false);
    }
  }, [user, getDataKey, activate, commitData, markDemo, loadPersonalData, adoptPortfolioKey, fetchUnderLiveKey, ensureSync, putExtraMeta, removeExtra, applyLoadedData, refreshExtras, buildAllParts, readPersonalForAll, resumeUnsavedSave]);

  // Sync callbacks can outlive the render they were made in.
  useEffect(() => { switchPortfolioRef.current = switchPortfolio; }, [switchPortfolio]);

  const createPortfolio = useCallback(async (rawName: string): Promise<boolean> => {
    const dk = getDataKey();
    if (!user || !dk) {
      toast.info('Unlock your data to create a portfolio.', { id: 'sync-locked' });
      return false;
    }
    const { value: name, error } = sanitizePortfolioName(rawName);
    if (error) {
      toast.error(error);
      return false;
    }
    if (portfolioNameTaken(name, Array.from(extraMetaRef.current.values()))) {
      toast.error(`A portfolio called "${name}" already exists. Pick another name.`);
      return false;
    }
    try {
      const account = accountSeqRef.current;
      const created = await createPortfolioRemote(supabase, user.id, dk, name);
      // Signed out meanwhile: another account's session never sees it.
      if (account !== accountSeqRef.current) {
        created.portfolioKey.fill(0);
        return false;
      }
      // Still locked: the new key mustn't outlive the lock, and the unlock's
      // list, read after the create, brings the portfolio back. Unlocked again,
      // it opens as usual: the key was made here, and that list may predate it.
      if (!getDataKey()) {
        created.portfolioKey.fill(0);
        return true;
      }
      // A list still loading predates this portfolio, so it mustn't apply.
      listedSeqRef.current = ++listSeqRef.current;
      adoptPortfolioKey(created);
      ensureSync(created);
      putExtraMeta(created.meta);
      analytics.portfolioCreated();
      await switchPortfolio(created.meta.id);
      return true;
    } catch (e) {
      if (e instanceof PortfolioLimitError) {
        toast.error(`You can have up to ${MAX_EXTRA_PORTFOLIOS} portfolios besides ${PERSONAL_PORTFOLIO_NAME}.`);
      } else {
        console.error('[portfolios] create failed:', e);
        toast.error("Couldn't create the portfolio. Try again.");
      }
      return false;
    }
  }, [user, getDataKey, adoptPortfolioKey, ensureSync, putExtraMeta, switchPortfolio]);

  // The name is inside the ciphertext, so a rename is an edit queued on the
  // portfolio's sync like any other.
  const renamePortfolio = useCallback(async (portfolioId: string, rawName: string): Promise<boolean> => {
    const sync = syncsRef.current.get(portfolioId);
    if (!user || !sync || refuseReadOnly(portfolioId)) return false;
    const { value: name, error } = sanitizePortfolioName(rawName);
    if (error) {
      toast.error(error);
      return false;
    }
    if (portfolioNameTaken(name, Array.from(extraMetaRef.current.values()), portfolioId)) {
      toast.error(`A portfolio called "${name}" already exists. Pick another name.`);
      return false;
    }
    if (!sync.rename(name)) return true;
    putExtraMeta(sync.doc.meta);
    // Source names in "All portfolios" carry the portfolio's name.
    refreshAll();
    if ((await sync.flush()) === 'synced') return true;
    toast.error("Couldn't rename the portfolio. Try again.");
    return false;
  }, [user, putExtraMeta, refuseReadOnly, refreshAll]);

  const deletePortfolio = useCallback(async (portfolioId: string): Promise<boolean> => {
    if (!user || !extraMetaRef.current.has(portfolioId)) return false;
    try {
      await deletePortfolioRemote(supabase, portfolioId);
    } catch (e) {
      console.error('[portfolios] delete failed:', e);
      toast.error("Couldn't delete the portfolio. Try again.");
      return false;
    }
    if (activePortfolioIdRef.current === portfolioId) await switchPortfolio(PERSONAL_PORTFOLIO_ID);
    removeExtra(portfolioId);
    refreshAll();
    return true;
  }, [user, switchPortfolio, removeExtra, refreshAll]);

  // After accepting an invite: list again so the joined portfolio has its
  // key and sync, then open it.
  const openJoinedPortfolio = useCallback(async (portfolioId: string): Promise<boolean> => {
    if (!user) return false;
    await loadExtraPortfolios(user.id);
    if (!extraMetaRef.current.has(portfolioId)) return false;
    await switchPortfolio(portfolioId);
    return true;
  }, [user, loadExtraPortfolios, switchPortfolio]);

  // The partner leaves a portfolio they were invited to. The owner's browser
  // re-keys it on its next load.
  const leavePortfolio = useCallback(async (portfolioId: string): Promise<boolean> => {
    if (!user || !extraMetaRef.current.has(portfolioId)) return false;
    try {
      await removeMember(supabase, portfolioId, user.id);
    } catch (e) {
      console.error('[portfolios] leave failed:', e);
      toast.error("Couldn't leave the portfolio. Try again.");
      return false;
    }
    analytics.portfolioLeft();
    if (activePortfolioIdRef.current === portfolioId) await switchPortfolio(PERSONAL_PORTFOLIO_ID);
    removeExtra(portfolioId);
    refreshAll();
    return true;
  }, [user, switchPortfolio, removeExtra, refreshAll]);

  // The owner removes the partner, then re-keys straight away so the key the
  // partner held opens nothing written from now on (encryption.md §8.9).
  const removePartner = useCallback(async (portfolioId: string, partnerId: string): Promise<boolean> => {
    const sync = syncsRef.current.get(portfolioId);
    if (!user || !sync) return false;
    try {
      await removeMember(supabase, portfolioId, partnerId);
    } catch (e) {
      console.error('[portfolios] remove partner failed:', e);
      toast.error("Couldn't remove your partner. Try again.");
      return false;
    }
    analytics.partnerRemoved();
    putExtraMeta({ ...sync.doc.meta, rotationDue: true });
    if ((await sync.requestRotation()) !== 'synced') {
      // rotation_due stays set on the server, so the next load tries again.
      toast.warning("Your partner no longer has access. Re-encrypting the portfolio didn't finish; it will retry next time you open Quantive.");
    }
    return true;
  }, [user, putExtraMeta]);

  // Puts back an earlier version as a new save, so the restore can itself be
  // undone from the same list.
  const restorePortfolioVersion = useCallback(async (portfolioId: string, revision: number): Promise<boolean> => {
    const sync = syncsRef.current.get(portfolioId);
    const dk = getDataKey();
    const currentKey = getPortfolioKey(portfolioId);
    if (!user || !sync || !dk || !currentKey || refuseReadOnly(portfolioId)) return false;
    try {
      const { content } = await openRevision(supabase, { userId: user.id, dataKey: dk, meta: sync.doc.meta, currentKey, revision });
      // A lock meanwhile zeroed both keys in place, and a server could have
      // made a version for zeroed keys: apply it only while both are live.
      if (getDataKey() !== dk) throw new PortfolioLockedError();
      if (getPortfolioKey(portfolioId) !== currentKey) throw new Error('the portfolio key changed during the restore');
      // An empty version (as created) shows the first-entry state, as on load.
      const restored = extraPortfolioData(content);
      sync.apply({ type: 'replaceAll', data: restored ?? { facts: [], refSources: [], goals: [] } });
      if (activePortfolioIdRef.current === portfolioId) {
        commitData(restored ? sync.doc.data : null);
        shownPortfolioRef.current = portfolioId;
        if (restored) setDefaultDateRange(restored);
      }
      refreshAll();
      if ((await sync.flush()) !== 'synced') return false;
      analytics.portfolioVersionRestored();
      return true;
    } catch (e) {
      // Locked meanwhile, whether the read failed on the zeroed keys or the
      // check above refused it: the unlock screen is up, and the restore can
      // run again after it.
      if (getDataKey() !== dk) return false;
      console.error('[portfolios] restore failed:', e);
      toast.error("Couldn't restore that version. Try again.");
      return false;
    }
  }, [user, getDataKey, getPortfolioKey, commitData, setDefaultDateRange, refuseReadOnly, refreshAll]);

  // A lock wipes the data key in place (KeySessionContext.lock), so a key read
  // before an await may be all zeros by the time it's used. Encryption and
  // decryption below therefore read it at the moment of use.
  const liveDataKey = useCallback((): Uint8Array => {
    const dk = getDataKey();
    if (!dk) throw new PortfolioLockedError();
    return dk;
  }, [getDataKey]);

  // The stored personal blob, decrypted: as stored, cleaned up for display,
  // and the shares in it. Empty when there's no row yet. Throws when the read
  // or the decryption fails.
  const readPersonalBlob = useCallback(async (userId: string): Promise<{ raw: Record<string, unknown>; base: PortfolioData; stored: Record<string, number> }> => {
    const { data: rows, error } = await supabase
      .from('portfolio_snapshots')
      .select('data, encrypted_data, nonce, enc_version')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1);
    if (error) throw error;
    if (!rows || rows.length === 0) {
      const empty: PortfolioData = { facts: [], refSources: [], goals: [] };
      return { raw: { ...empty }, base: empty, stored: {} };
    }
    const decoded = await decodeSnapshot(rows[0] as unknown as SnapshotRow, { userId, dataKey: liveDataKey() });
    const raw = decoded.data as Partial<RawCloudPortfolio>;
    const base = normalisePortfolio(raw, 'share-save').data;
    const isObject = typeof raw === 'object' && raw !== null && !Array.isArray(raw);
    return { raw: isObject ? (raw as Record<string, unknown>) : { ...base }, base, stored: coerceShares(raw?.portfolioShares) };
  }, [liveDataKey]);

  // Shares exist only for extra portfolios. An account that lists none and has
  // no Family access, as owner or partner, can't hold any, so its personal
  // saves skip the shares read. While access is unknown, the save reads.
  const mayHoldShares = useCallback((): boolean => {
    const access = familyAccessRef.current;
    return extraMetaRef.current.size > 0 || access === null || access.ownsFamily || access.coveredAsPartner;
  }, []);

  // Before a personal save: shares set on another device since this tab read
  // them must survive it. Best effort; unread, the save keeps this tab's shares.
  const refreshStoredShares = useCallback(async (userId: string) => {
    const account = accountSeqRef.current;
    try {
      const { stored } = await readPersonalBlob(userId);
      adoptStoredShares(stored, account);
    } catch {
      // Offline, locked or undecryptable: keep the shares in memory.
    }
  }, [adoptStoredShares, readPersonalBlob]);

  // Saves the shares into the personal blob: reads the latest blob, merges,
  // writes it back. Reading first keeps entries another device saved before
  // the read, and leaves a blob that can't be decrypted as it is. The write
  // isn't conditional, so an entry saved between the read and the write is
  // lost (encryption.md §9.1). Never rejects.
  const writeShares = useCallback(async (userId: string, seq: number): Promise<boolean> => {
    const current = () => seq === accountSeqRef.current;
    const onScreen = () => current() && activePortfolioIdRef.current === ALL_PORTFOLIOS_ID;
    if (!current() || dirtySharesRef.current.size === 0) return true;
    if (!getDataKey()) {
      // The share stays unsaved in this tab; Retry after unlocking saves it.
      if (onScreen()) setSyncStatus('error');
      toast.info('Unlock your data to sync this change.', { id: 'sync-locked' });
      return false;
    }
    if (onScreen()) setSyncStatus('syncing');
    try {
      const { raw, base, stored } = await readPersonalBlob(userId);
      if (!current()) return false;
      const edited = [...dirtySharesRef.current].map((id) => [id, shareOf(sharesRef.current, id)] as const);
      const shares = { ...stored, ...Object.fromEntries(edited) };
      // Only the shares change: the blob goes back as stored, so rows the
      // cleanup would drop and fields a newer build wrote survive.
      const updated = { ...raw, portfolioShares: shares } as unknown as PersonalSnapshot;
      await upsertEncryptedSnapshot(supabase, userId, updated, liveDataKey());
      if (!current()) return false;
      // A share changed again while this write ran stays for the next one.
      for (const [id, share] of edited) {
        if (shareOf(sharesRef.current, id) === share) dirtySharesRef.current.delete(id);
      }
      adoptStoredShares(shares, seq);
      // An unsaved personal copy is what Personal shows, so the view keeps counting it.
      allPersonalRef.current = unsavedPersonalRef.current ?? nullIfEmpty(base);
      refreshAll();
      if (onScreen()) {
        setSyncStatus('synced');
        setTimeout(() => setSyncStatus(prev => (prev === 'synced' ? 'idle' : prev)), 2000);
      }
      return true;
    } catch (e) {
      if (!current()) return false;
      if (e instanceof PortfolioLockedError) {
        // The share stays unsaved in this tab; Retry after unlocking saves it.
        if (onScreen()) setSyncStatus('error');
        toast.info('Unlock your data to sync this change.', { id: 'sync-locked' });
        return false;
      }
      console.error('[portfolios] share save failed:', e);
      analytics.cloudSyncFailed({ reason: isTransientError(e) ? 'transient' : 'terminal' });
      if (onScreen()) setSyncStatus('error');
      toast.error("Couldn't save your share. It stays in this tab; use Retry at the top of the page.", {
        id: 'cloud-sync-error',
      });
      return false;
    }
  }, [getDataKey, liveDataKey, readPersonalBlob, refreshAll, adoptStoredShares]);

  // Each share save sends the shares as they are when its turn comes.
  const queueShareWrite = useCallback((userId: string): Promise<boolean> => {
    const seq = accountSeqRef.current;
    return enqueuePersonalWrite(() => writeShares(userId, seq));
  }, [writeShares, enqueuePersonalWrite]);
  // switchPortfolio and the cloud load, defined above, retry unsaved shares through it.
  useEffect(() => { queueShareWriteRef.current = queueShareWrite; }, [queueShareWrite]);

  const setPortfolioShare = useCallback(async (portfolioId: string, share: number): Promise<boolean> => {
    if (!user || !extraMetaRef.current.has(portfolioId)) return false;
    const value = coerceShares({ [portfolioId]: share })[portfolioId];
    if (value === undefined) return false;
    if (value === shareOf(sharesRef.current, portfolioId)) return true;
    sharesRef.current = { ...(sharesRef.current ?? {}), [portfolioId]: value };
    dirtySharesRef.current.add(portfolioId);
    refreshAll();
    analytics.portfolioShareSet();
    return queueShareWrite(user.id);
  }, [user, refreshAll, queueShareWrite]);

  // Save the personal portfolio when the user is authenticated AND their
  // email is confirmed. Extra portfolios save through their sync.
  const saveToCloud = useCallback(async (portfolioData: PortfolioData) => {
    if (!user) return;
    if (!user.email_confirmed_at) {
      // EmailConfirmationBanner already conveys this state persistently in
      // both shell and non-shell routes, with a Resend action. Firing a toast
      // here on every save attempt is duplicative. Silent stash + retry once
      // email_confirmed_at flips (see effect below).
      pendingCloudSaveRef.current = portfolioData;
      return;
    }

    const myId = ++requestIdRef.current;
    const isLatest = () => requestIdRef.current === myId;

    lastAttemptRef.current = portfolioData;

    // Every authenticated user has user_keys and saves go
    // through the v1 encrypted path. 'locked' users (session restored, DK
    // not in memory) cannot save remotely until they re-unlock; the global
    // RequireUnlock modal prompts them.
    if (keySession.status === 'locked') {
      toast.info('Unlock your data to sync this change.', {
        id: 'sync-locked',
      });
      return;
    }

    if (!keySession.getDataKey()) {
      // Defensive: status said unlocked-encrypted but DK is gone. Surface
      // and bail — the user will be re-prompted on next save attempt.
      toast.error("Couldn't sync this change. Unlock your data again to retry.");
      return;
    }

    // The personal blob also carries the shares of extra portfolios; keep them.
    const withShares = (p: PortfolioData): PersonalSnapshot => {
      const shares = sharesRef.current;
      return shares && Object.keys(shares).length > 0 ? { ...p, portfolioShares: { ...shares } } : p;
    };
    const userId = user.id;
    const saveSeq = ++personalSaveSeqRef.current;
    const isCurrent = () => saveSeq === personalSaveSeqRef.current;
    // A portfolio switch makes this save stale for status only: it still
    // writes, retries and reports a failure. A newer personal save or an
    // account change replaces it, even mid-read.
    const outcome = await enqueuePersonalWrite(async () => {
      if (!isCurrent()) return null;
      const result = await attemptCloudSync(portfolioData, {
        // Re-reads the stored shares unless the account can't have any, then
        // encrypts with the live key: the save waits on that read, its turn
        // and the retry's delay, and a lock meanwhile wipes a key read earlier.
        // Replaced during the read, it writes nothing; attemptCloudSync then
        // returns null.
        upsert: async (p) => {
          if (mayHoldShares()) await refreshStoredShares(userId);
          if (!isCurrent()) return;
          return upsertEncryptedSnapshot(supabase, userId, withShares(p), liveDataKey());
        },
        isLatest,
        isCurrent,
        delay: (ms) => new Promise(r => setTimeout(r, ms)),
        onStatus: setSyncStatus,
        onError: (reason) => analytics.cloudSyncFailed({ reason }),
      });
      // Settled before the queue moves on, so a read waiting on it sees it.
      if (result === 'synced') unsavedPersonalRef.current = null;
      if (result === 'error') unsavedPersonalRef.current = portfolioData;
      return result;
    });

    if (outcome === 'synced') {
      // Brief green-check confirmation, then return to idle. Guarded so a
      // newer in-flight save isn't yanked back to idle by this stale timer.
      setTimeout(() => {
        setSyncStatus(prev => (prev === 'synced' ? 'idle' : prev));
      }, 2000);
    } else if (outcome === 'error') {
      if (activePortfolioIdRef.current === PERSONAL_PORTFOLIO_ID) {
        toast.error("Couldn't sync. Your changes stay in this tab; use Retry at the top of the page.", {
          id: 'cloud-sync-error',
        });
      } else {
        // Its own id: another view's sync error mustn't replace it.
        toast.error("Couldn't save your last change to Personal. It stays in this tab: open Personal and use Retry.", {
          id: 'personal-sync-error',
        });
      }
    }
    // outcome === null: replaced by a newer personal save; do nothing.
  }, [user, keySession, refreshStoredShares, liveDataKey, enqueuePersonalWrite, mayHoldShares]);

  const retrySync = useCallback(() => {
    const portfolioId = activePortfolioIdRef.current;
    if (user && portfolioId === ALL_PORTFOLIOS_ID) {
      void queueShareWrite(user.id);
      return;
    }
    if (user && portfolioId !== PERSONAL_PORTFOLIO_ID) {
      void syncsRef.current.get(portfolioId)?.flush();
      return;
    }
    if (!lastAttemptRef.current) return;
    saveToCloud(lastAttemptRef.current);
  }, [user, saveToCloud, queueShareWrite]);

  // Retry pending cloud save once the user confirms their email
  useEffect(() => {
    if (user?.email_confirmed_at && pendingCloudSaveRef.current) {
      saveToCloud(pendingCloudSaveRef.current);
      pendingCloudSaveRef.current = null;
      toast.success('Email confirmed. Your data is synced.', { id: 'email-synced' });
    }
  }, [user?.email_confirmed_at, saveToCloud]);

  // Load from cloud when user signs in.
  //
  // Gated on keySession.status: while 'locked' we defer the load until the
  // user unlocks (otherwise we'd try to decrypt without a DK). Once status
  // flips to 'unlocked-encrypted', this effect re-fires and the load proceeds.
  useEffect(() => {
    if (!user) {
      // Only drop the skeleton once auth is *confirmed* guest. While auth is
      // still restoring a session we don't yet know if a user is coming back,
      // so keep the skeleton armed to avoid flashing "upload your file".
      if (!authLoading) setIsCloudLoading(false);
      return;
    }
    if (keySession.status === 'locked') return;

    const loadFromCloud = async () => {
      const seq = ++loadSeqRef.current;
      const dk = getDataKey();
      try {
        const listed = await loadExtraPortfolios(user.id);
        // Locked while listing: the unlock runs this load again.
        if (seq !== loadSeqRef.current || getDataKey() !== dk) return;
        // A list that couldn't be fetched (offline, say) leaves the portfolios
        // in memory, which stand in for it: the one open shows again from its
        // sync, even when this load overtook the switch that opened it.
        const extraIds = listed ? listed.map((p) => p.meta.id) : [...extraMetaRef.current.keys()];
        // Reopen the portfolio this tab has open, if it's still theirs. Its
        // sync's view keeps any edits not saved before a lock. Only a first load
        // goes by the stored id: other tabs write it too, and following them
        // would close a form open here.
        const remembered = shownPortfolioRef.current === activePortfolioIdRef.current
          ? activePortfolioIdRef.current
          : readActivePortfolioId(user.id);
        if (remembered === ALL_PORTFOLIOS_ID && extraIds.length > 0) {
          const usable = await readPersonalForAll(user.id);
          if (seq !== loadSeqRef.current) return;
          // Without the shares the view can't open; Personal opens below instead.
          if (usable) {
            activate(ALL_PORTFOLIOS_ID);
            shownPortfolioRef.current = ALL_PORTFOLIOS_ID;
            const parts = buildAllParts();
            setPortfolioParts(parts);
            applyLoadedData(combinePortfolios(parts));
            // Shares left unsaved before a lock get another go.
            if (dirtySharesRef.current.size > 0) void queueShareWriteRef.current(user.id);
            return;
          }
        }
        // This load also reruns over an open view (each auth event brings a new
        // user object), so the view it opens never keeps the previous data:
        // All portfolios' combined copy must never become editable as Personal.
        const target = extraIds.find((id) => id === remembered);
        if (target) {
          activate(target);
          shownPortfolioRef.current = target;
          applyLoadedData(syncsRef.current.get(target)?.doc.data ?? null);
          return;
        }
        // A rerun over Personal keeps what's on screen when its read fails, or
        // finds no row, or loses the race to an entry made while it ran.
        const wasPersonal = activePortfolioIdRef.current === PERSONAL_PORTFOLIO_ID;
        const savesBefore = personalSaveSeqRef.current;
        let personal: PortfolioData | null;
        try {
          personal = await loadPersonalData(user.id);
        } catch (e) {
          // A lock meanwhile isn't a failed load: the unlock runs this load again.
          if (seq === loadSeqRef.current && !(e instanceof PortfolioLockedError) && shownPortfolioRef.current !== PERSONAL_PORTFOLIO_ID) {
            personalLoadFailedRef.current = true;
            toast.error(PERSONAL_LOAD_FAILED_MESSAGE, { id: 'personal-load-failed' });
          }
          throw e;
        }
        if (seq !== loadSeqRef.current || personalSaveSeqRef.current !== savesBefore) return;
        personalLoadFailedRef.current = false;
        shownPortfolioRef.current = PERSONAL_PORTFOLIO_ID;
        activate(PERSONAL_PORTFOLIO_ID);
        if (personal) {
          applyLoadedData(personal);
          resumeUnsavedSave(personal);
        } else if (!wasPersonal) {
          applyLoadedData(null);
        }
      } catch (e) {
        console.error('Failed to load from cloud:', e);
      } finally {
        if (seq === loadSeqRef.current) setIsCloudLoading(false);
      }
    };
    loadFromCloud();
    // Depends on `keySession.status` (not the whole `keySession` object).
    // The provider value is a fresh object on every KeySessionProvider
    // render, so a `keySession` dep would re-fire this effect on every
    // ancestor re-render — three loads at sign-in instead of one, all
    // returning the same row (see diagnostic logs captured 2026-05-24).
    // The effect only reads `status` (for the early return) and
    // `getDataKey()` (a stable useCallback), so `status` is the only
    // identity we actually care about.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, authLoading, keySession.status, setDefaultDateRange]);

  // A partner's (or another device's) saves show up when this tab comes
  // back into view. There's no realtime channel; this is the v1 refresh.
  useEffect(() => {
    if (!user || keySession.status === 'locked') return;
    let lastCheck = 0;
    const due = () => {
      const now = Date.now();
      if (now - lastCheck < FOCUS_REFRESH_INTERVAL_MS) return false;
      lastCheck = now;
      return true;
    };
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      const portfolioId = activePortfolioIdRef.current;
      // The personal part of "All portfolios" refreshes when the view reopens.
      if (portfolioId === ALL_PORTFOLIOS_ID) {
        if (due()) void refreshExtras().then(refreshAll);
        return;
      }
      const sync = syncsRef.current.get(portfolioId);
      if (!sync || !sync.settled) return;
      if (!due()) return;
      const handlers = syncHandlersRef.current;
      handlers.fetch(portfolioId).then((latest) => {
        if (!latest) {
          handlers.onForbidden(portfolioId);
          return;
        }
        const current = sync.doc.meta;
        if (latest.meta.revision === current.revision && latest.meta.keyEpoch === current.keyEpoch) return;
        if (sync.adopt(latest)) handlers.onView(portfolioId, sync.doc);
      }).catch(() => {
        // Offline or locked: the next focus tries again.
      });
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [user, keySession.status, refreshExtras, refreshAll]);

  // Load from localStorage for guests
  useEffect(() => {
    if (user) return; // cloud load handles authenticated users
    // Critical: hold off while auth is still resolving. Without this gate a
    // page load with a prior user's cache flashes that data to whoever
    // opened the tab before getSession() returns. See H3 in
    // docs/logout-data-leak-remediation.md.
    if (authLoading) return;
    // Opened straight on /demo, which got here first: the demo stays on screen.
    if (isMockDataRef.current) return;
    const own = readGuestData();
    if (own) applyLoadedData(own);
  }, [user, authLoading, applyLoadedData]);

  // ── Edits ───────────────────────────────────────────────────────────────
  //
  // Every edit is a PortfolioOp (src/lib/portfolioOps.ts). In an extra
  // portfolio the op goes to its sync, which saves it and replays it if
  // someone else saved first. Otherwise it applies to what's on screen and
  // the personal path saves the result: guests to localStorage, signed-in
  // users to the cloud.
  const mutate = useCallback((op: PortfolioOp): EditResult => {
    const portfolioId = activePortfolioIdRef.current;
    const refused: EditResult = { data: dataRef.current, changed: false, refused: true };
    if (user && portfolioId !== PERSONAL_PORTFOLIO_ID) {
      if (refuseReadOnly(portfolioId)) return refused;
      if (shownPortfolioRef.current !== portfolioId) {
        toast.info("This portfolio hasn't finished loading. Try again in a moment, or open it again.", { id: 'portfolio-loading' });
        return refused;
      }
      const sync = syncsRef.current.get(portfolioId);
      if (!sync) {
        toast.error("Couldn't save this change. Open the portfolio again and retry.");
        return refused;
      }
      const result = sync.apply(op);
      if (result.rejection) toast.error(result.rejection);
      if (result.changed) commitData(sync.doc.data);
      return result;
    }
    // The demo stands in for the user's own portfolio. An entry or an import
    // ends it and goes into that portfolio; any other edit is to the demo
    // itself, so it shows but is stored nowhere.
    const onDemo = isMockDataRef.current;
    if (onDemo && op.type !== 'addEntries' && op.type !== 'replaceAll') {
      const result = applyOp(dataRef.current, op);
      if (result.rejection) toast.error(result.rejection);
      if (result.changed) {
        commitData(result.data);
        toast.info("Changes to the demo aren't saved.", { id: 'demo-not-saved' });
      }
      return result;
    }
    if (user && personalLoadFailedRef.current) {
      toast.error(PERSONAL_LOAD_FAILED_MESSAGE, { id: 'personal-load-failed' });
      return refused;
    }
    // Still loading: the save would replace the history the load is reading.
    if (user && shownPortfolioRef.current !== PERSONAL_PORTFOLIO_ID) {
      toast.info('Your personal portfolio is still loading. Try again in a moment.', { id: 'personal-loading' });
      return refused;
    }

    // A signed-in user's demo only opens over an empty Personal.
    const own = !onDemo ? dataRef.current : user ? null : readGuestData();
    const result = applyOp(own, op);
    if (result.rejection) toast.error(result.rejection);
    if (!result.changed || !result.data) return result;
    commitData(result.data);
    markDemo(false);
    if (!user) localStorage.setItem(STORAGE_KEY, JSON.stringify(result.data));
    saveToCloud(result.data);
    return result;
  }, [user, commitData, markDemo, saveToCloud, refuseReadOnly]);

  // The open portfolio and whose session it is, for work that finishes later.
  // The counter tells a guest from the next one after a sign-in and sign-out.
  const currentView = useCallback(
    () => `${accountSeqRef.current}/${previousUserIdRef.current}/${activePortfolioIdRef.current}`,
    [],
  );

  const loadFile = useCallback(async (file: File) => {
    const pickedFor = currentView();
    setIsLoading(true);
    try {
      const buffer = await file.arrayBuffer();
      // exceljs (~700 KB) is heavy — load it only when a user actually drops a spreadsheet.
      const { parsePortfolioExcel } = await import('@/lib/dataProcessor');
      const parsed = await parsePortfolioExcel(buffer);
      // An import replaces the open portfolio, so it must still be the one,
      // and the account, that the file was picked for.
      if (currentView() !== pickedFor) {
        toast.error(`Nothing was imported from ${file.name}: another portfolio or account was opened while it was being read. Open the right one and import the file again.`);
        return;
      }
      // Guests keep a local cache for offline-first reload; authed users go
      // cloud-only (encryption.md §8.6). mutate handles both.
      // Refused in a read-only portfolio (the toast says why).
      if (!mutate({ type: 'replaceAll', data: parsed, keepGoals: true }).changed) return;
      setDefaultDateRange(parsed);
      analytics.fileUploaded({ rowCount: parsed.facts.length, sourceCount: parsed.refSources.length });
      toast.success(`Imported ${parsed.facts.length} values from ${file.name}`);
    } catch (e: unknown) {
      console.error('Failed to parse file:', e);
      const msg = e instanceof Error ? e.message : 'Failed to parse spreadsheet. Check the format and try again.';
      const reason = !(e instanceof Error)
        ? 'unknown'
        : msg.includes('no sheets')
          ? 'no_sheets'
          : msg.includes('No data found')
            ? 'no_data'
            : msg.includes('No valid fact records')
              ? 'no_valid_facts'
              : 'parse_error';
      analytics.fileUploadFailed({ reason });
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  }, [currentView, mutate, setDefaultDateRange]);

  const loadMockData = useCallback(() => {
    // Demo data replaces what's on screen; an extra portfolio's entries are real.
    if (activePortfolioIdRef.current !== PERSONAL_PORTFOLIO_ID) return;
    const mock = generateMockData();
    commitData(mock);
    markDemo(true);
    setDefaultDateRange(mock);
    // Never stored: STORAGE_KEY may hold the guest's own portfolio.
    // (No toast: the persistent DemoBanner already signals that demo data is loaded.)
  }, [setDefaultDateRange, commitData, markDemo]);

  const leaveDemo = useCallback(() => {
    analytics.dataCleared();
    setFilters(defaultFilters);
    applyLoadedData(user ? null : readGuestData());
  }, [user, applyLoadedData]);

  const addMeasurement = useCallback((
    entries: NewEntry[],
    opts?: { date?: Date },
  ): boolean => {
    if (entries.length === 0) return true;
    const clean = entries.map(e => ({ ...e, name: sanitizeSourceName(e.name).value })).filter(e => e.name.length > 0);

    // Default to today; callers may pass a back-dated value for spreadsheet
    // migrators. Clamp to the past — future dates would distort forecasts.
    const date = opts?.date ? new Date(opts.date) : new Date();
    // Normalize to start of day for consistency with Excel ingestion
    date.setHours(0, 0, 0, 0);
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    if (date.getTime() > todayMidnight.getTime()) date.setTime(todayMidnight.getTime());

    const result = mutate({ type: 'addEntries', date, entries: clean });
    if (!result.changed) return wasKept(result);
    if (result.data) setDefaultDateRange(result.data);
    analytics.measurementAdded({ count: clean.length });
    return true;
  }, [mutate, setDefaultDateRange]);

  const updateRefSource = useCallback((
    idSource: string,
    patch: SourcePatch,
  ) => {
    mutate({ type: 'updateSource', idSource, patch });
  }, [mutate]);

  const renameSource = useCallback((oldId: string, newName: string) => {
    const oldTrimmed = oldId.trim();
    const sanitized = sanitizeSourceName(newName);
    if (sanitized.error) {
      toast.error(sanitized.error);
      return;
    }
    const next = sanitized.value;
    if (next === oldTrimmed) return;
    // Picking a name another source already uses would silently merge two
    // sources' history; the op rejects it and mutate shows why.
    const { changed } = mutate({ type: 'renameSource', from: oldTrimmed, to: next });
    if (!changed) return;
    // Source-filter state holds names by string id — keep it in sync so a
    // currently-applied filter doesn't silently drop the renamed source.
    setFilters(prev => {
      if (!prev.sources.includes(oldTrimmed)) return prev;
      return { ...prev, sources: prev.sources.map(s => (s === oldTrimmed ? next : s)) };
    });
  }, [mutate]);

  // ── Individual measurement edit / delete ────────────────────────────────
  //
  // Facts have no stable id today — the (date, idSource) tuple is the
  // identifier, mirroring the addMeasurement "replace day" semantics. If a
  // legacy spreadsheet ingest produced duplicates on the same (date, source),
  // edit fans out to all of them and delete removes all of them. Acceptable:
  // the duplicates were already indistinguishable to every other consumer.

  const updateMeasurement = useCallback(
    (date: Date, idSource: string, patch: { sourceVl?: number; currency?: CurrencyCode }): boolean => {
      const result = mutate({ type: 'updateEntry', date, idSource, patch });
      if (result.changed) analytics.measurementEdited();
      return wasKept(result);
    },
    [mutate],
  );

  // Re-insert a set of previously-removed facts. Powers the delete-undo toast.
  // Idempotent and non-clobbering: a fact is only restored if its (date,
  // idSource) key is currently absent, so a double-tap on Undo is a no-op and
  // an undo that lands after the user has already re-entered a value for the
  // same slot won't overwrite the newer value.
  const restoreFacts = useCallback((facts: FactRow[]) => {
    if (facts.length === 0) return;
    const result = mutate({ type: 'restoreEntries', facts });
    if (!result.changed) return;
    if (result.data) setDefaultDateRange(result.data);
    analytics.measurementRestored();
  }, [mutate, setDefaultDateRange]);

  const deleteMeasurement = useCallback(
    (date: Date, idSource: string) => {
      const dateKey = date.getTime();
      const target = idSource.trim();
      // Snapshot the facts we're about to remove so the undo toast can put
      // them back verbatim (value + currency + any legacy duplicates).
      const removed = (dataRef.current?.facts ?? []).filter(
        f => f.date.getTime() === dateKey && f.idSource.trim() === target,
      );
      // Undo may only put them back where they came from: the same account's
      // same portfolio, and never the demo's into the user's own.
      const deletedFrom = currentView();
      const fromDemo = isMockDataRef.current;
      const result = mutate({ type: 'deleteEntry', date, idSource });
      if (!result.changed) return;
      // Date range may have shrunk if we removed the only fact for the
      // earliest or latest date — recompute so charts don't keep showing
      // an empty edge.
      if (result.data) setDefaultDateRange(result.data);
      analytics.measurementDeleted();
      toast.success(`Entry from ${formatDate(date)} deleted`, {
        action: {
          label: 'Undo',
          onClick: () => {
            if (currentView() === deletedFrom && isMockDataRef.current === fromDemo) restoreFacts(removed);
            else toast.error("The entry wasn't restored: another portfolio is open now. Open the one it was in and add it again.");
          },
        },
        duration: 6000,
      });
    },
    [currentView, mutate, setDefaultDateRange, restoreFacts],
  );

  // ── Goals ───────────────────────────────────────────────────────────────
  //
  // Goals live inside the same encrypted portfolio blob (see types.ts), so
  // every goal edit is an op like any other.

  const addGoal = useCallback(
    (input: { name: string; targetAmount: number; targetCurrency: CurrencyCode; targetDate: string }): Goal | null => {
      const goal: Goal = {
        id: crypto.randomUUID(),
        name: input.name.trim(),
        targetAmount: input.targetAmount,
        targetCurrency: input.targetCurrency,
        targetDate: input.targetDate,
        createdAt: new Date().toISOString(),
      };
      // With no portfolio yet the op starts an empty one, so the goal still
      // has a home; goals don't need entries to exist.
      if (mutate({ type: 'addGoal', goal }).refused) return null;
      analytics.goalCreated();
      return goal;
    },
    [mutate],
  );

  const updateGoal = useCallback(
    (id: string, patch: GoalPatch): boolean => wasKept(mutate({ type: 'updateGoal', id, patch })),
    [mutate],
  );

  const archiveGoal = useCallback((id: string) => {
    mutate({ type: 'archiveGoal', id, archivedAt: new Date().toISOString() });
  }, [mutate]);

  const updateFilters = useCallback((partial: Partial<FilterState>) => {
    setFilters(prev => ({ ...prev, ...partial }));
  }, []);

  const enrichedFacts = useMemo<EnrichedFact[]>(() => {
    if (!data) return [];
    const sourceMap = new Map(data.refSources.map(s => [s.idSource.trim(), s]));

    return data.facts.map(f => {
      const source = sourceMap.get(f.idSource.trim());
      return {
        ...f,
        volatType: source?.volatType ?? 'Unknown',
        isLiquid: source?.transferableInDays ?? false,
      };
    });
  }, [data]);

  const allSources = useMemo(() => {
    if (!data) return [];
    return [...new Set(data.facts.map(f => f.idSource))].sort();
  }, [data]);

  const allVolatTypes = useMemo(() => {
    if (!data) return [];
    return [...new Set(data.refSources.map(s => s.volatType))].sort();
  }, [data]);

  const dateRange = useMemo<[Date, Date] | null>(() => {
    const bounds = factTimeBounds(enrichedFacts);
    return bounds ? [new Date(bounds[0]), new Date(bounds[1])] : null;
  }, [enrichedFacts]);

  const filteredFacts = useMemo(() => {
    let result = enrichedFacts;
    const [startDate, endDate] = filters.dateRange;
    if (startDate) result = result.filter(f => f.date >= startDate);
    if (endDate) result = result.filter(f => f.date <= endDate);
    if (filters.sources.length > 0) result = result.filter(f => filters.sources.includes(f.idSource));
    if (filters.volatTypes.length > 0) result = result.filter(f => filters.volatTypes.includes(f.volatType));
    if (filters.liquidFilter !== 'all') result = result.filter(f => f.isLiquid === (filters.liquidFilter === 'liquid'));
    return result;
  }, [enrichedFacts, filters]);

  // Drop snapshots whose total can't be computed — fxConvertAt returns NaN
  // when fx_rates haven't loaded yet, or when a fact's currency has no rate
  // available on its snapshot date. NaN propagates through every downstream
  // arithmetic (kpis, charts, yearly earnings) so it's far cleaner to hide
  // the broken date until it can be valued correctly than to render "€NaN"
  // across the dashboard.
  const snapshots = useMemo<Snapshot[]>(() => {
    const grouped = new Map<number, EnrichedFact[]>();
    filteredFacts.forEach(f => {
      const key = f.date.getTime();
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(f);
    });

    return Array.from(grouped.entries())
      .sort(([a], [b]) => a - b)
      .map(([ts, facts]) => {
        const snapDate = new Date(ts);
        const sources = facts.map(f => ({
          name: f.idSource,
          value: fxConvertAt(f.sourceVl, f.currency, displayCurrency.code, snapDate),
          volatType: f.volatType,
          isLiquid: f.isLiquid,
        }));
        return {
          date: snapDate,
          total: sources.reduce((sum, s) => sum + s.value, 0),
          sources,
        };
      })
      .filter(snap => Number.isFinite(snap.total));
  }, [filteredFacts, fxConvertAt, displayCurrency.code]);

  const allSnapshots = useMemo<Snapshot[]>(() => {
    const grouped = new Map<number, EnrichedFact[]>();
    enrichedFacts.forEach(f => {
      const key = f.date.getTime();
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(f);
    });
    return Array.from(grouped.entries())
      .sort(([a], [b]) => a - b)
      .map(([ts, facts]) => {
        const snapDate = new Date(ts);
        const sources = facts.map(f => ({
          name: f.idSource,
          value: fxConvertAt(f.sourceVl, f.currency, displayCurrency.code, snapDate),
          volatType: f.volatType,
          isLiquid: f.isLiquid,
        }));
        return {
          date: snapDate,
          total: sources.reduce((sum, s) => sum + s.value, 0),
          sources,
        };
      })
      .filter(snap => Number.isFinite(snap.total));
  }, [enrichedFacts, fxConvertAt, displayCurrency.code]);

  // Most recent currency per source — drives the modal's defaults so a row
  // pre-seeded for an existing source starts in the same currency it was last
  // recorded in.
  const lastCurrencyBySource = useMemo<Map<string, CurrencyCode>>(() => {
    const acc = new Map<string, { ts: number; ccy: CurrencyCode }>();
    if (!data) return new Map();
    for (const f of data.facts) {
      const key = f.idSource.trim();
      const ts = f.date.getTime();
      const prev = acc.get(key);
      if (!prev || ts > prev.ts) acc.set(key, { ts, ccy: f.currency });
    }
    return new Map(Array.from(acc.entries()).map(([k, v]) => [k, v.ccy]));
  }, [data]);

  const kpis = useMemo<KPIData>(() => {
    if (snapshots.length === 0) return defaultKpis;

    const latest = snapshots[snapshots.length - 1];
    const currentNetWorth = latest.total;

    const oneMonthAgo = new Date(latest.date);
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    const momSnapshot = findClosestSnapshot(snapshots, oneMonthAgo, latest);
    const momChange = momSnapshot ? ((currentNetWorth - momSnapshot.total) / momSnapshot.total) * 100 : 0;

    const oneYearAgo = new Date(latest.date);
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
    const yoySnapshot = findClosestSnapshot(snapshots, oneYearAgo, latest);
    const yoyChange = yoySnapshot ? ((currentNetWorth - yoySnapshot.total) / yoySnapshot.total) * 100 : 0;
    const yoyNetWorth = yoySnapshot ? yoySnapshot.total : 0;

    const sourceCount = latest.sources.length;
    const volatilityDataAvailable = latest.sources.some(s => s.volatType.toLowerCase() !== 'unknown');
    const volatileTotal = latest.sources
      .filter(s => s.volatType.toLowerCase().includes('volatile') && !s.volatType.toLowerCase().includes('non'))
      .reduce((sum, s) => sum + s.value, 0);
    const liquidTotal = latest.sources.filter(s => s.isLiquid).reduce((sum, s) => sum + s.value, 0);

    return {
      currentNetWorth,
      momChange,
      yoyChange,
      yoyNetWorth,
      sourceCount,
      volatilityDataAvailable,
      volatilePercent: currentNetWorth > 0 ? (volatileTotal / currentNetWorth) * 100 : 0,
      liquidPercent: currentNetWorth > 0 ? (liquidTotal / currentNetWorth) * 100 : 0,
    };
  }, [snapshots]);

  // Active goals only (archived are still in the blob but hidden from the UI).
  // Sorted by createdAt ascending so the staged-gate "first goal" rule reads
  // off index 0 consistently.
  const goals = useMemo<Goal[]>(() => {
    const all = data?.goals ?? [];
    return all
      .filter(g => !g.archivedAt)
      .sort((a, b) => {
        const ta = Date.parse(a.createdAt);
        const tb = Date.parse(b.createdAt);
        if (ta !== tb) return ta - tb;
        return a.id < b.id ? -1 : 1;
      });
  }, [data]);

  // Live "you just crossed the line" emitter for goal_completed.
  // Compares the most recent snapshot total against each active goal's target
  // (in the goal's targetCurrency) and fires the analytics event the first
  // time a given goal id is observed crossed in this session. Honours the
  // "no portfolio data in events" rule — the event payload is empty.
  // (Agent A added a creation-time emitter on GoalsPage; this complements it.)
  useEffect(() => {
    if (!allSnapshots.length || !goals.length) return;
    const latest = allSnapshots[allSnapshots.length - 1];
    if (!latest) return;
    for (const goal of goals) {
      if (goalCrossedRef.current.has(goal.id)) continue;
      // Convert latest total from display currency back to the goal's
      // targetCurrency at the most recent snapshot date. fxConvertAt handles
      // same-currency as identity and returns NaN if rates are missing.
      const totalInTarget = fxConvertAt(
        latest.total,
        displayCurrency.code,
        goal.targetCurrency,
        latest.date,
      );
      if (!Number.isFinite(totalInTarget)) continue;
      if (totalInTarget >= goal.targetAmount) {
        goalCrossedRef.current.add(goal.id);
        analytics.goalCompleted();
      }
    }
  }, [allSnapshots, goals, fxConvertAt, displayCurrency.code]);

  const isAll = activePortfolioId === ALL_PORTFOLIOS_ID;
  const activePortfolioName = activePortfolioId === PERSONAL_PORTFOLIO_ID
    ? PERSONAL_PORTFOLIO_NAME
    : isAll
      ? ALL_PORTFOLIOS_NAME
      : extraPortfolios.find((p) => p.id === activePortfolioId)?.name ?? '';

  const value = {
    data,
    enrichedFacts,
    filters,
    updateFilters,
    snapshots,
    allSnapshots,
    kpis,
    allSources,
    allVolatTypes,
    dateRange,
    loadFile,
    loadMockData,
    leaveDemo,
    addMeasurement,
    updateMeasurement,
    deleteMeasurement,
    updateRefSource,
    renameSource,
    isLoading: isLoading || isCloudLoading,
    isMockData,
    syncStatus,
    retrySync,
    lastCurrencyBySource,
    goals,
    addGoal,
    updateGoal,
    archiveGoal,
    activePortfolioId,
    activePortfolioName,
    extraPortfolios,
    switchPortfolio,
    createPortfolio,
    renamePortfolio,
    deletePortfolio,
    openJoinedPortfolio,
    leavePortfolio,
    removePartner,
    restorePortfolioVersion,
    portfolioParts: isAll ? portfolioParts : NO_PARTS,
    setPortfolioShare,
    readOnlyReason: isAll
      ? 'all_portfolios' as const
      : readOnlyReason(extraPortfolios.find((p) => p.id === activePortfolioId), familyAccess),
  };

  return (
    <PortfolioContext.Provider value={value}>
      {children}
    </PortfolioContext.Provider>
  );
}
