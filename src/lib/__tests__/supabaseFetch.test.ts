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
});
