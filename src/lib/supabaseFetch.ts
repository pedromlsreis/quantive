/**
 * Fetch for the Supabase client.
 *
 * It gives up on a request with no complete answer after a minute. Personal
 * saves run one at a time, and opening Personal waits for them, so one request
 * left open would hold up both. Sign-in requests count too: a database request
 * first waits for a token being refreshed. A minute is well past the time the
 * database lets one statement run (encryption.md §9.1).
 *
 * It also refuses a database request that lost its sign-in (see lacksSignIn).
 */
export const REQUEST_TIMEOUT_MS = 60_000;
/** A large body gets a second more for each of these. */
const UPLOAD_BYTES_PER_SECOND = 10_000;

/** What a guest may read. Every other table and function belongs to an account. */
const PUBLIC_TABLES = ['benchmarks'];

/**
 * Without a session (a token refresh that was given up, say) supabase-js sends
 * the public key as the token. The database answers such a read with no rows
 * and no error, which would pass for an empty portfolio that the next save
 * replaces (encryption.md §9.2).
 */
function lacksSignIn(url: string, headers: Headers): boolean {
  const table = /\/rest\/v1\/([^/?]+)/.exec(url)?.[1];
  if (!table || PUBLIC_TABLES.includes(table)) return false;
  const token = headers.get('Authorization');
  return !token || token === `Bearer ${headers.get('apikey')}`;
}

export const supabaseFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  // Edge functions (deleting an account, say) may take longer and have their own limit.
  if (url.includes('/functions/v1/')) return fetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (lacksSignIn(url, headers)) return Promise.reject(new Error('Not signed in'));
  const uploadMs = typeof init?.body === 'string' ? Math.floor(init.body.length / UPLOAD_BYTES_PER_SECOND) * 1000 : 0;
  // Not AbortSignal.timeout: Safari has it only from 16. The timer isn't cleared
  // on the response, whose body can stall too; aborting a finished request does nothing.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS + uploadMs);
  return fetch(input, { ...init, signal: init?.signal ?? controller.signal });
};
