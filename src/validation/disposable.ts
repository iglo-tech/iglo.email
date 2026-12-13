// Native (B186, D206): disposable-domain lists, fetched in parallel every hour into instance.db.
// Ported from the owner's own validation code: JSON arrays or one domain a line with `#`
// comments; one list that fails keeps its last good domains and never stops the others.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import { normalizeDomain } from "@/validation/settings";

export const REFRESH_MS = 60 * 60 * 1000;
/** A failed list is tried again sooner than the hour, but not in a tight loop. */
export const RETRY_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
/** One list's body; a larger one is refused and its last good domains stay. */
export const MAX_LIST_BYTES = 16 * 1024 * 1024;
/** One list's domains, so a hostile list cannot fill the database. */
export const MAX_LIST_DOMAINS = 1_000_000;

interface SourceRow {
  id: bigint;
  url: string;
  body_hash: string;
  domains: bigint;
  fetched_at: string | null;
  attempted_at: string | null;
  error: string | null;
}

/** A list's state, as the instance settings page shows it. */
export interface DisposableSource {
  url: string;
  domains: number;
  fetched_at: string | null;
  attempted_at: string | null;
  error: string | null;
}

class ListError extends Error {}

/** When a configured list is next due, in ms since the epoch. */
function dueAt(url: string, rows: ReadonlyArray<SourceRow>): number {
  const row = rows.find((item) => item.url === url);
  if (!row?.attempted_at) {
    return 0;
  }
  const attempted = Date.parse(row.attempted_at);
  return attempted + (row.error ? RETRY_MS : REFRESH_MS);
}

/** Reads a response body up to `MAX_LIST_BYTES`, refusing a larger one without buffering it. */
async function boundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_LIST_BYTES) {
    throw new ListError(`larger than ${MAX_LIST_BYTES} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_LIST_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ListError(`larger than ${MAX_LIST_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/** The domains of a list body: a JSON array of strings, or text with one domain a line. */
export function parseList(body: string): Array<string> {
  const text = body.replace(/^﻿/, "").trim();
  let entries: Array<unknown>;
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ListError("not a JSON array");
    }
    if (!Array.isArray(parsed)) {
      throw new ListError("not a JSON array");
    }
    entries = parsed;
  } else {
    entries = text.split(/\r?\n/).map((line) => line.replace(/#.*$/, ""));
  }
  const domains = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") {
      continue;
    }
    const domain = normalizeDomain(entry);
    if (domain) {
      domains.add(domain);
      if (domains.size > MAX_LIST_DOMAINS) {
        throw new ListError(`more than ${MAX_LIST_DOMAINS} domains`);
      }
    }
  }
  return [...domains];
}

export function createDisposableLists(options: {
  db: Database;
  clock: Clock;
  /** The lists to keep, and whether to fetch at all; read on each refresh. */
  settings: () => { enabled: boolean; lists: ReadonlyArray<string> };
  /** An attention line for a list that failed (a fetch, a status, a body). */
  attention: (line: string) => void;
  /** The fetch to use. */
  fetch: typeof fetch;
}) {
  const { db, clock } = options;
  const fetcher = options.fetch;
  const sources = () =>
    db.query<SourceRow, []>("SELECT * FROM disposable_sources ORDER BY id").all();
  const lookup = db.query<{ found: number }, [string]>(
    "SELECT 1 AS found FROM disposable_domains WHERE domain = ? LIMIT 1",
  );

  /** Fetches one list: its domains and body hash, or why it failed. */
  async function fetchList(url: string, signal: AbortSignal) {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetcher(url, {
      signal: AbortSignal.any([signal, timeout]),
      // A list URL is the instance owner's choice; a redirect is not followed, so a list host
      // cannot point the fetch at another (private) address (D206).
      redirect: "error",
      headers: { accept: "application/json, text/plain;q=0.9, */*;q=0.1" },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ListError(`HTTP ${response.status}`);
    }
    const body = await boundedText(response);
    const hash = createHash("sha256").update(body).digest("hex");
    return { hash, body };
  }

  /** Writes one list's outcome: its domains when the body changed, else only its times. */
  function store(url: string, outcome: { hash: string; body: string } | { error: string }) {
    const now = clock.now().toISOString();
    const existing = db
      .query<SourceRow, [string]>("SELECT * FROM disposable_sources WHERE url = ?")
      .get(url);
    if ("error" in outcome) {
      writeTransaction(db, () => {
        if (existing) {
          db.run("UPDATE disposable_sources SET attempted_at = ?, error = ? WHERE id = ?", [
            now,
            outcome.error,
            existing.id,
          ]);
        } else {
          db.run("INSERT INTO disposable_sources (url, attempted_at, error) VALUES (?, ?, ?)", [
            url,
            now,
            outcome.error,
          ]);
        }
      });
      return;
    }
    if (existing && existing.body_hash === outcome.hash && existing.fetched_at) {
      db.run(
        "UPDATE disposable_sources SET fetched_at = ?, attempted_at = ?, error = NULL WHERE id = ?",
        [now, now, existing.id],
      );
      return;
    }
    let domains: Array<string>;
    try {
      domains = parseList(outcome.body);
    } catch (error) {
      store(url, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    writeTransaction(db, () => {
      const id =
        existing?.id ??
        db
          .query<{ id: bigint }, [string]>(
            "INSERT INTO disposable_sources (url) VALUES (?) RETURNING id",
          )
          .get(url)?.id;
      if (id === undefined) {
        throw new Error("disposable source row missing");
      }
      db.run("DELETE FROM disposable_domains WHERE source = ?", [id]);
      const insert = db.prepare<void, [string, bigint]>(
        "INSERT OR IGNORE INTO disposable_domains (domain, source) VALUES (?, ?)",
      );
      try {
        for (const domain of domains) {
          insert.run(domain, id);
        }
      } finally {
        insert.finalize();
      }
      db.run(
        "UPDATE disposable_sources SET body_hash = ?, domains = ?, fetched_at = ?, attempted_at = ?, error = NULL WHERE id = ?",
        [outcome.hash, domains.length, now, now, id],
      );
    });
  }

  /** Lists no longer named by the setting go, with their domains. */
  function prune(keep: ReadonlyArray<string>) {
    const gone = sources().filter((row) => !keep.includes(row.url));
    if (!gone.length) {
      return;
    }
    writeTransaction(db, () => {
      for (const row of gone) {
        db.run("DELETE FROM disposable_domains WHERE source = ?", [row.id]);
        db.run("DELETE FROM disposable_sources WHERE id = ?", [row.id]);
      }
    });
  }

  return {
    /**
     * Whether the domain is on a list. Exact names only, as the owner's code matched: a list that
     * names a shared suffix (`co.uk`, `github.io`) must not take every address under it.
     */
    has(domain: string): boolean {
      return lookup.get(domain) !== null;
    },
    /** Each configured list's state. */
    status(): Array<DisposableSource> {
      const rows = sources();
      return options.settings().lists.map((url) => {
        const row = rows.find((item) => item.url === url);
        return {
          url,
          domains: Number(row?.domains ?? 0),
          fetched_at: row?.fetched_at ?? null,
          attempted_at: row?.attempted_at ?? null,
          error: row?.error ?? null,
        };
      });
    },
    /**
     * Fetches every due list in parallel (all of them with `force`), stores each outcome in turn,
     * and drops lists the setting no longer names. Answers when the next list is due, in ms since
     * the epoch, or null when validation is off.
     */
    async refresh(signal: AbortSignal, force = false): Promise<number | null> {
      const { enabled, lists } = options.settings();
      prune(lists);
      if (!enabled || !lists.length) {
        return null;
      }
      const now = clock.now().getTime();
      const rows = sources();
      const due = lists.filter((url) => force || dueAt(url, rows) <= now);
      // Each list is stored as its own fetch settles, so at most one body per list in flight is
      // held, not every body until the slowest list answers.
      const settle = async (url: string) => {
        let fetched: { hash: string; body: string };
        try {
          fetched = await fetchList(url, signal);
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          const message =
            error instanceof ListError
              ? error.message
              : error instanceof Error
                ? error.name === "TimeoutError"
                  ? "timed out"
                  : error.message
                : String(error);
          store(url, { error: message });
          options.attention(`Disposable list ${url} failed: ${message}`);
          return;
        }
        if (signal.aborted) {
          return;
        }
        try {
          store(url, fetched);
        } catch (error) {
          options.attention(
            `Disposable list ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      await Promise.all(due.map(settle));
      if (signal.aborted) {
        return null;
      }
      const after = sources();
      return Math.min(...lists.map((url) => dueAt(url, after)));
    },
  };
}
export type DisposableLists = ReturnType<typeof createDisposableLists>;
