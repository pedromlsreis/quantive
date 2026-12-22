import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { REQUEST_TIMEOUT_MS, supabaseFetch } from '../supabaseFetch';

/** A server that never answers: the request ends only when it is aborted. */
const neverAnswers = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
}));

const client = createClient('https://example.supabase.co', 'key', {
  accessToken: async () => 'token',
  global: { fetch: supabaseFetch },
});

beforeEach(() => {
  neverAnswers.mockClear();
  vi.stubGlobal('fetch', neverAnswers);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function outcomeAfter(ms: number, request: PromiseLike<unknown>) {
  const settled = vi.fn();
  void Promise.resolve(request).then(settled, settled);
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

/** The client a request goes out on once its sign-in has lapsed: supabase-js sends the public key instead of a token. */
const signedOut = createClient('https://example.supabase.co', 'key', {
  auth: { persistSession: false, autoRefreshToken: false, storageKey: 'signed-out' },
  global: { fetch: supabaseFetch },
});

describe('supabaseFetch', () => {
  // Value: protects=a save the server never answers fails, so the saves and loads queued behind it go ahead and Retry is offered;
  // fails_when=a database request can stay open forever, which holds the personal write queue until a reload loses the entry;
  // why_new=the queue tests in PortfolioContext.allPortfolios.test.tsx mock the client, so every request there settles; seam=fetch stubbed under the real Supabase client; no_claim=what the server did with the abandoned write
  it('gives up on a save that gets no answer, as an error the caller handles', async () => {
    const settled = await outcomeAfter(REQUEST_TIMEOUT_MS, client.from('portfolio_snapshots').upsert({ user_id: 'u1' }));
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).toMatchObject({ data: null, error: { message: expect.stringContaining('AbortError') } });
  });

  // Value: protects=a stuck token refresh can't hold up the saves either: each request waits for the token first;
  // fails_when=only database requests are limited;
  // why_new=the client above has a ready token; seam=fetch stubbed; no_claim=how the auth client retries
  it('gives up on a token refresh too', async () => {
    const settled = await outcomeAfter(REQUEST_TIMEOUT_MS, supabaseFetch('https://example.supabase.co/auth/v1/token?grant_type=refresh_token'));
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ name: 'AbortError' });
  });

  // Value: protects=a slow save on a poor connection isn't cut off early, and edge functions, which may take longer, keep their own limit;
  // fails_when=the limit drops under a minute, or applies to a function such as checkout;
  // why_new=nothing else covers which requests are limited; seam=as above; no_claim=none
  it('waits a full minute first, and leaves edge functions alone', async () => {
    expect(await outcomeAfter(59_000, client.from('portfolio_snapshots').select())).not.toHaveBeenCalled();
    expect(await outcomeAfter(10 * REQUEST_TIMEOUT_MS, client.functions.invoke('create-checkout'))).not.toHaveBeenCalled();
  });

  // Value: protects=a large save on a slow connection still going out isn't given up as if nothing answered;
  // fails_when=the limit ignores how much there is to send;
  // why_new=the saves above are a few bytes; seam=fetch stubbed; no_claim=real upload speed
  it('gives a large save longer, for the upload', async () => {
    const save = client.from('portfolio_snapshots').upsert({ user_id: 'u1', encrypted_data: 'x'.repeat(1_000_000) });
    const settled = await outcomeAfter(REQUEST_TIMEOUT_MS, save);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * REQUEST_TIMEOUT_MS);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ error: { message: expect.stringContaining('AbortError') } });
  });

  // Value: protects=an answer that starts and then stalls is given up too, so a load can't hang on its body;
  // fails_when=the limit is lifted once the headers arrive;
  // why_new=the requests above never answer at all; seam=fetch stubbed with a body that ends only on abort; no_claim=none
  it('gives up on an answer that never finishes', async () => {
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(body) {
        init?.signal?.addEventListener('abort', () => body.error(new DOMException('aborted', 'AbortError')));
      },
    }), { status: 200 }));
    const settled = await outcomeAfter(REQUEST_TIMEOUT_MS - 1, client.from('portfolio_snapshots').select());
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ data: null, error: { message: expect.stringContaining('AbortError') } });
  });

  // Value: protects=a sign-in that lapsed is never read as an empty account, which the next save would then store over the real one;
  // fails_when=a request without a sign-in reaches the database, which answers it with no rows and no error;
  // why_new=the client above always has a token; seam=fetch stubbed with that answer; no_claim=the database's own rules
  it.each([
    ['read', () => signedOut.from('portfolio_snapshots').select().maybeSingle()],
    ['save', () => signedOut.from('portfolio_snapshots').upsert({ user_id: 'u1' })],
    ['function call', () => signedOut.rpc('save_portfolio')],
  ])('refuses a %s of account data without a sign-in', async (_what, request) => {
    const answersNothing = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', answersNothing);
    expect(await request()).toMatchObject({ data: null, error: { message: expect.stringMatching(/signed in/) } });
    expect(answersNothing).not.toHaveBeenCalled();
  });

  // Value: protects=the refusal above survives a client that leaves the header out, or passes a Request, once supabase-js changes;
  // fails_when=only the public key in the header counts as signed out;
  // why_new=the installed client always sends a URL and a header; seam=fetch stubbed; no_claim=none
  it.each([
    ['without the header', () => supabaseFetch('https://example.supabase.co/rest/v1/portfolio_snapshots', { headers: { apikey: 'key' } })],
    ['as a Request', () => supabaseFetch(new Request('https://example.supabase.co/rest/v1/portfolio_snapshots', { headers: { apikey: 'key', Authorization: 'Bearer key' } }))],
  ])('refuses one sent %s', async (_what, request) => {
    vi.stubGlobal('fetch', async () => new Response('[]', { status: 200 }));
    await expect(request()).rejects.toThrow(/signed in/);
  });

  it('still reads the public benchmarks without one', async () => {
    vi.stubGlobal('fetch', async () => new Response('[{"value":1}]', { status: 200 }));
    expect(await signedOut.from('benchmarks').select()).toMatchObject({ data: [{ value: 1 }], error: null });
  });
});
