// One list out of several projects' lists.
import type { ProjectThread } from "@/inbox/types";

/** Where each project's list continues; null at its end. A project not named starts at the top. */
export interface Cursor {
  readonly next: ReadonlyMap<string, string | null>;
  /** Rows already fetched that are older than what another project may still have. */
  readonly held: ReadonlyArray<ProjectThread>;
}

export interface Page {
  readonly rows: ReadonlyArray<ProjectThread>;
  readonly cursor: Cursor | null;
  /** Projects whose mail couldn't be loaded, while others could. */
  readonly failed: ReadonlyArray<string>;
}

export const newestFirst = (a: ProjectThread, b: ProjectThread) =>
  b.last_message_at.localeCompare(a.last_message_at);

/** One page of the projects' lists merged by date: a row is shown once nothing newer can follow. */
export async function mergePage(
  slugs: ReadonlyArray<string>,
  cursor: Cursor,
  load: (
    slug: string,
    before: string | undefined,
  ) => Promise<{
    threads: ReadonlyArray<ProjectThread>;
    next: string | null;
  }>,
): Promise<Page> {
  const waiting = new Set(cursor.held.map((row) => row.project));
  const wanted = slugs.filter((slug) => cursor.next.get(slug) !== null && !waiting.has(slug));
  const answers = await Promise.allSettled(
    wanted.map((slug) => load(slug, cursor.next.get(slug) ?? undefined)),
  );
  const next = new Map(cursor.next);
  const rows = [...cursor.held];
  const failed: Array<string> = [];
  let failure: unknown;
  for (const [index, answer] of answers.entries()) {
    const slug = wanted[index] ?? "";
    if (answer.status === "rejected") {
      failure = answer.reason;
      failed.push(slug);
      next.set(slug, null);
    } else {
      next.set(slug, answer.value.next);
      rows.push(...answer.value.threads);
    }
  }
  if (failed.length > 0 && failed.length === wanted.length) {
    throw failure;
  }
  rows.sort(newestFirst);
  const cutoff = slugs
    .flatMap((slug) =>
      next.get(slug) === null
        ? []
        : [rows.findLast((row) => row.project === slug)?.last_message_at ?? ""],
    )
    .reduce((latest, at) => (at > latest ? at : latest), "");
  const held = rows.filter((row) => row.last_message_at < cutoff);
  const done = held.length === 0 && slugs.every((slug) => next.get(slug) === null);
  return {
    rows: rows.filter((row) => row.last_message_at >= cutoff),
    cursor: done ? null : { next, held },
    failed,
  };
}
