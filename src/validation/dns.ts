// Native (B186, D206): whether a domain can receive mail, by RFC 5321 section 5.1: its MX records,
// else its A or AAAA records (the implicit MX). Ported from the owner's own validation code
// (D206): resolvers 1.1.1.1 and 8.8.8.8, 5 s timeout, 3 tries, answers cached for an hour, and a
// transient DNS failure counts as a pass, so a resolver outage never refuses an address.
import { Resolver } from "node:dns/promises";
import type { Clock } from "@/clock";

/** `pass`: it has a mail server. `fail`: the domain does not exist or names none. */
export type MailDomain = "pass" | "fail" | "transient";

const TIMEOUT_MS = 5000;
const TRIES = 3;
const TTL_MS = 60 * 60 * 1000;
/** Bounded memory: the oldest answer goes first once this many domains are cached. */
const MAX_CACHED = 10_000;
/** Lookups in flight at once; a batch of new domains waits for room instead of flooding DNS. */
const MAX_IN_FLIGHT = 16;
/** Checks waiting for room; past this a check answers `transient` at once (D206). */
const MAX_WAITING = 64;
/**
 * The longest a caller waits for one check, room included. The resolver's own retries back off
 * (5 s, 3 tries took about 30 s against a silent server), so a slow zone cannot hold every caller:
 * past the deadline the answer is `transient`, a pass, and the lookup finishes on its own.
 */
const DEADLINE_MS = 10_000;

/** Codes that say the domain, or the record type, does not exist: a real answer. */
const ABSENT = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ENONAME"]);

interface Lookup {
  resolveMx(domain: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolve4(domain: string): Promise<Array<string>>;
  resolve6(domain: string): Promise<Array<string>>;
}

const code = (error: unknown): string =>
  error && typeof error === "object" && "code" in error ? String(error.code) : "";

/** Records of one type: an array (maybe empty) when the answer is authoritative, else `transient`. */
async function records<T>(query: () => Promise<Array<T>>): Promise<Array<T> | "transient"> {
  try {
    return await query();
  } catch (error) {
    return ABSENT.has(code(error)) ? [] : "transient";
  }
}

async function lookUp(resolver: Lookup, domain: string): Promise<MailDomain> {
  const mx = await records(() => resolver.resolveMx(domain));
  if (mx === "transient") {
    return "transient";
  }
  if (mx.length) {
    // RFC 7505: a single MX of "." (a null MX) says the domain accepts no mail.
    const usable = mx.filter((record) => record.exchange !== "" && record.exchange !== ".");
    return usable.length ? "pass" : "fail";
  }
  const [a, aaaa] = await Promise.all([
    records(() => resolver.resolve4(domain)),
    records(() => resolver.resolve6(domain)),
  ]);
  if ((a !== "transient" && a.length) || (aaaa !== "transient" && aaaa.length)) {
    return "pass";
  }
  return a === "transient" || aaaa === "transient" ? "transient" : "fail";
}

export function createMailDomainCheck(options: {
  clock: Clock;
  /** The resolvers to ask, read on each lookup so a settings change applies at once. */
  servers: () => ReadonlyArray<string>;
}) {
  const cache = new Map<string, { result: MailDomain; expires: number }>();
  let resolver: { servers: string; lookup: Lookup } | undefined;
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  /** Hands the slot to the next waiter, still counted, or frees it. */
  const release = () => {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      inFlight--;
    }
  };
  const pending = new Map<string, Promise<MailDomain>>();

  const current = (): Lookup => {
    const servers = options.servers().join(",");
    if (resolver?.servers !== servers) {
      const created = new Resolver({ timeout: TIMEOUT_MS, tries: TRIES });
      if (servers) {
        created.setServers(servers.split(","));
      }
      resolver = { servers, lookup: created };
    }
    return resolver.lookup;
  };

  /** One lookup in a slot; a check whose deadline passed while it waited gives its turn on. */
  async function run(domain: string, expired: AbortSignal): Promise<MailDomain> {
    if (inFlight >= MAX_IN_FLIGHT) {
      if (waiting.length >= MAX_WAITING) {
        return "transient";
      }
      // A caller whose deadline passes leaves the queue, so expired callers never fill it.
      const turn = await new Promise<boolean>((resolve) => {
        const take = () => {
          expired.removeEventListener("abort", leave);
          resolve(true);
        };
        const leave = () => {
          const index = waiting.indexOf(take);
          if (index !== -1) {
            waiting.splice(index, 1);
          }
          resolve(false);
        };
        waiting.push(take);
        expired.addEventListener("abort", leave, { once: true });
      });
      if (!turn) {
        return "transient";
      }
    } else {
      inFlight++;
    }
    try {
      return await lookUp(current(), domain);
    } catch {
      return "transient";
    } finally {
      release();
    }
  }

  /** `run`, or `transient` once the deadline passes; the lookup itself is not cut. */
  async function bounded(domain: string): Promise<MailDomain> {
    const deadline = new AbortController();
    const timer = options.clock
      .sleep(DEADLINE_MS, deadline.signal)
      .then(() => "transient" as const)
      .catch(() => "transient" as const);
    try {
      return await Promise.race([run(domain, deadline.signal), timer]);
    } finally {
      deadline.abort();
    }
  }

  return {
    /** The domain's answer, from the cache while it is younger than an hour. */
    async check(domain: string): Promise<MailDomain> {
      const now = options.clock.now().getTime();
      const cached = cache.get(domain);
      if (cached && cached.expires > now) {
        return cached.result;
      }
      const running = pending.get(domain);
      if (running) {
        return running;
      }
      const lookup = bounded(domain).then((result) => {
        pending.delete(domain);
        // A transient answer is not kept: the next check asks again.
        if (result !== "transient") {
          cache.delete(domain);
          cache.set(domain, {
            result,
            expires: options.clock.now().getTime() + TTL_MS,
          });
          if (cache.size > MAX_CACHED) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
              cache.delete(oldest);
            }
          }
        }
        return result;
      });
      pending.set(domain, lookup);
      return lookup;
    },
  };
}
export type MailDomainCheck = ReturnType<typeof createMailDomainCheck>;
