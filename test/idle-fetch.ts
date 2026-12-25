// Requests whose answer the product must give in time. The limit is idle time (test/progress.ts): an
// answer that waits on a timer, a lock or a peer for longer fails by name, on a slow host too, and one
// that the host only computes slowly does not.
import { whileProgress } from "@/test/progress";

const plain = (url: string, init?: RequestInit) => fetch(url, init);

/** `send` (fetch), failing by name when no answer comes in `idleMs` of idle time. */
export function idleFetch(idleMs: number): typeof plain;
export function idleFetch<A extends [url: string, ...rest: Array<any>]>(
  idleMs: number,
  send: (...args: A) => Promise<Response>,
): (...args: A) => Promise<Response>;
export function idleFetch(
  idleMs: number,
  send: (url: string, ...rest: Array<any>) => Promise<Response> = plain,
) {
  return (url: string, ...rest: Array<any>) =>
    // The path only: a query can hold an address.
    whileProgress(send(url, ...rest), { label: `The answer to ${new URL(url).pathname}`, idleMs });
}
