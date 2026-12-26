// Requests whose answer the product must give in time. The limit is idle time (test/progress.ts): an
// answer that waits on a timer, a lock or a peer for longer fails by name, on a slow host too, and one
// that the host only computes slowly does not.
import { whileProgress } from "@/test/progress";

type Send<A extends Array<any>> = (url: string, init: RequestInit, ...rest: A) => Promise<Response>;

/** `response` once its whole body has arrived; the caller can still read it. */
export async function withBody(response: Response): Promise<Response> {
  await response.clone().arrayBuffer();
  return response;
}

/**
 * `send` (fetch), which gives the answer once its whole body has arrived. Without that in `idleMs` of
 * idle time, or of CPU time, it fails by name, and the request is aborted. Not for a stream that is read as it comes.
 */
export function idleFetch<A extends Array<any> = []>(idleMs: number, send?: Send<A>) {
  return async (url: string, init: RequestInit = {}, ...rest: A): Promise<Response> => {
    const abort = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    // The path only: a query can hold an address.
    const label = `The answer to ${new URL(url).pathname}`;
    const sent = { ...init, signal };
    try {
      const answer = send ? send(url, sent, ...rest) : fetch(url, sent);
      return await whileProgress(answer.then(withBody), { label, idleMs, cpuMs: idleMs });
    } catch (error) {
      abort.abort(error);
      throw error;
    }
  };
}
