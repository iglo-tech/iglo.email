import { expect, test } from "bun:test";
import type { ProjectThread } from "@/inbox/types";
import { mergePage } from "@/web/inbox/lib/merge";
import type { Cursor, Page } from "@/web/inbox/lib/merge";

const row = (project: string, day: number): ProjectThread => ({
  project,
  uuid: `${project}-${day}`,
  mailbox_uuid: "m",
  subject: "",
  snippet: "",
  participants: [],
  recipients: [],
  folder: "inbox",
  unread_count: 0,
  is_starred: false,
  message_count: 1,
  has_attachments: false,
  last_message_at: `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`,
  draft_uuid: null,
  send_problem: null,
});

/** Serves each project's days in pages of `size`, the cursor being the place to go on from. */
function server(lists: ReadonlyMap<string, ReadonlyArray<number>>, size: number) {
  return async (slug: string, before: string | undefined) => {
    const days = lists.get(slug) ?? [];
    const start = Number(before ?? 0);
    const end = start + size;
    return {
      threads: days.slice(start, end).map((day) => row(slug, day)),
      next: end < days.length ? String(end) : null,
    };
  };
}

async function readAll(
  slugs: ReadonlyArray<string>,
  load: Parameters<typeof mergePage>[2],
): Promise<Array<Page>> {
  const pages: Array<Page> = [];
  let cursor: Cursor | null = { next: new Map(), held: [] };
  while (cursor) {
    const page: Page = await mergePage(slugs, cursor, load);
    pages.push(page);
    cursor = page.cursor;
  }
  return pages;
}

const days = (pages: ReadonlyArray<Page>) =>
  pages.flatMap((page) => page.rows.map((item) => item.uuid));

test("projects' lists are merged newest first, with every row once", async () => {
  const lists = new Map([
    ["acme", [30, 29, 28, 5, 4]],
    ["kite", [27, 3, 2, 1]],
    ["empty", []],
  ]);
  const pages = await readAll(["acme", "kite", "empty"], server(lists, 2));
  expect(days(pages)).toEqual([
    "acme-30",
    "acme-29",
    "acme-28",
    "kite-27",
    "acme-5",
    "acme-4",
    "kite-3",
    "kite-2",
    "kite-1",
  ]);
});

test("a row is held back while another project may still have a newer one", async () => {
  const lists = new Map([
    ["acme", [30, 29, 28]],
    ["kite", [10]],
  ]);
  const page = await mergePage(["acme", "kite"], { next: new Map(), held: [] }, server(lists, 2));
  expect(days([page])).toEqual(["acme-30", "acme-29"]);
  expect(page.cursor?.held.map((item) => item.uuid)).toEqual(["kite-10"]);
});

test("one project that can't be read doesn't hide the others", async () => {
  const load = server(new Map([["acme", [3]]]), 2);
  const failing: typeof load = async (slug, before) =>
    slug === "kite" ? Promise.reject(new Error("down")) : load(slug, before);
  const page = await mergePage(["acme", "kite"], { next: new Map(), held: [] }, failing);
  expect(days([page])).toEqual(["acme-3"]);
  expect(page.failed).toEqual(["kite"]);
  const failure = await mergePage(["kite"], { next: new Map(), held: [] }, failing).catch(
    (error: unknown) => error,
  );
  expect(failure).toEqual(new Error("down"));
});
