/**
 * Fetch for the Supabase client that gives up on a request with no complete
 * answer after a minute. Personal saves run one at a time, and opening Personal
 * waits for them, so one request left open would hold up both. Sign-in requests
 * count too: a database request first waits for a token being refreshed.
 *
 * A minute leaves room for a slow connection, and is well past the time the
 * database lets one statement run, so an abandoned write has ended by the time
 * the next one starts (encryption.md §9.1).
 */
export const REQUEST_TIMEOUT_MS = 60_000;

export const supabaseFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  // Edge functions (deleting an account, say) may take longer and have their own limit.
  if (url.includes('/functions/v1/')) return fetch(input, init);
  // Not AbortSignal.timeout: Safari has it only from 16. The timer isn't cleared
  // on the response, whose body can stall too; aborting a finished request does nothing.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  return fetch(input, { ...init, signal: init?.signal ?? controller.signal });
};
