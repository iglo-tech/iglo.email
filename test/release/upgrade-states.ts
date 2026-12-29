// The stored states the upgrade check's own steps would never leave behind: one row of every status
// and kind the earlier release's schema allows, made through its API, or named in UNSTORED with the
// reason it is not. `missingStates` reads the schema, so a new value cannot be forgotten.
import { Database } from "bun:sqlite";
import { deepStrictEqual, equal, notDeepStrictEqual } from "node:assert/strict";
import { join } from "node:path";
import { must } from "@/invariant";
import { untilState } from "@/test/wait";

/** What the check stores no row of: a `table.column=value`, or a whole table. */
export const UNSTORED: Record<string, string> = {
  "sends.status=sending": "only while a mail is handed over: needs a crash",
  "campaign_deliveries.status=claimed": "only while a mail is handed over: needs a crash",
  "webhook_deliveries.status=failed": "takes a day of failures",
  "lists.type=temporary": "no API, page or import creates one",
  "templates.type=campaign_visual": "the API refuses it",
  "sequences.source=external": "needs an external database",
  source_stream_seen: "needs an external database",
  source_stream_retries: "needs an external database",
  test_sends: "the log of test mails",
  "ses_messages.kind=test": "SES events of test mails",
  "inbox_messages.status=sending": "only while a mail is handed over: needs a crash",
  "inbox_message_state.evidence=conflicting": "requires contradictory verified originals",
  "inbox_evidence_sources.state=conflicting": "requires contradictory verified originals",
  "inbox_import_jobs.status=running": "a stopping server ends its imports: needs a crash",
  dmarc_receipts: "only populated by live SES DMARC reports on an unheld shared Inbox generation",
  ses_alerts: "needs a window of over 100 sent mails with SES events",
  analytics_summaries: "a cache of counts, off by default",
  mat_list_subscriber_stats: "unused: lists are counted when read",
  "admin_account.twofa_type=totp": "a project's user has it",
};

/** People beside the News readers, by what happens to them. */
export const PEOPLE = [
  "refused", // their server refuses every mail
  "lost", // the answer to their mail is lost
  "blocked", // a rule blocks their address
  "disabled",
  "bounces", // SES reports a permanent bounce
  "complains", // SES reports a complaint
  "joined", // confirmed a double opt-in list
  "joins", // confirms it from an old mail, after the upgrade
  "waits", // never confirms it
  "staffer", // gets the marketing sequence's mail
  "later", // refused for now: their mail is still queued at the upgrade
] as const;
export type Person = (typeof PEOPLE)[number];
export const person = (slug: string, who: Person) => `${slug}-${who}@example.net`;
const is = (to: string, who: Person) => to.endsWith(`-${who}@example.net`);
/** How their mail servers answer; `later` only until `open` says so. */
export const mailServers = (open: () => boolean) => ({
  reject: (to: string) => is(to, "refused") || (is(to, "later") && !open() && "451 try later"),
  reply: ({ to }: { to: Array<string> }) =>
    to.some((address) => is(address, "lost")) ? null : "250 queued",
});

/** What is filled must differ from the settings of a new install: a lost value comes back as those. */
export function otherThan(fresh: Record<string, unknown>, filled: Record<string, unknown>) {
  for (const [key, value] of Object.entries(filled)) {
    notDeepStrictEqual(
      value,
      fresh[key],
      `${key} is filled with its default, so losing it is unseen`,
    );
  }
}

export type Request = <T = { id: number; uuid: string }>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;

/** Everyone but `blocked` and `disabled` can be on the double opt-in list or the Others list. */
export async function addPeople(request: Request, slug: string, staff: number) {
  const list = (body: Record<string, string>) =>
    request("POST", "/api/lists", { optin: "single", type: "private", ...body });
  const others = await list({ name: "Others" });
  const club = await list({ name: "Club", type: "public", optin: "double" });
  await list({ name: "Former", status: "archived" });
  const membership: Partial<Record<Person, number>> = {
    joined: club.id,
    joins: club.id,
    waits: club.id,
    staffer: staff,
    later: staff,
  };
  const people = new Map<Person, { id: number; uuid: string }>();
  for (const who of PEOPLE) {
    const added = await request("POST", "/api/subscribers", {
      email: person(slug, who),
      // The same for everyone: the opt-in mail greets by name.
      name: "Someone",
      status: who === "disabled" ? "disabled" : "enabled",
      lists: [membership[who] ?? others.id],
      preconfirm_subscriptions: who !== "joins" && who !== "waits",
    });
    people.set(who, added);
  }
  for (const [value, action] of [
    [person(slug, "blocked"), "block"],
    [`${slug}.blocked.example`, "block"],
  ]) {
    await request("POST", "/api/address-rules", { value, action, note: "theirs" });
  }
  return { others: others.id, club, people };
}

/** Drafts of every kind and a campaign layout; none of them is ever sent. */
export async function addContent(request: Request, staff: number) {
  await request("POST", "/api/templates", {
    name: "Stored layout",
    type: "campaign",
    subject: "",
    body: "<html><body>{{ content | raw }}</body></html>",
  });
  for (const [type, body, source] of [
    ["richtext", "<p>Rich</p>", null],
    ["plain", "Plain", null],
    ["markdown", "# Marked", null],
    ["visual", "<p>Blocks</p>", "{}"],
  ]) {
    await request("POST", "/api/campaigns", {
      name: `Stored ${type}`,
      subject: `Stored ${type}`,
      lists: [staff],
      type: "regular",
      content_type: type,
      messenger: "email",
      body,
      body_source: source,
    });
  }
}

/**
 * Sequences in every status, with enrollments that ended or wait in each way. The first step waits a
 * month, so none of them sends.
 */
export async function addSequences(
  request: Request,
  { template, list }: { template: number; list: number },
  readers: ReadonlyArray<{ id: number; email: string }>,
) {
  const step = { wait: "P30D", kind: "marketing", template_id: template };
  const add = (name: string, status: string, rest: Record<string, unknown> = {}) =>
    request("POST", "/api/sequences", {
      name,
      status,
      reentry: "after_exit",
      list_id: list,
      trigger: { event: `started ${name}` },
      steps: [
        {
          ...step,
          on_false: "skip",
          cap_policy: "skip",
          condition: { event: "visited", since: "P30D" },
        },
        { ...step, on_false: "exit", cap_policy: "defer" },
      ],
      ...rest,
    });
  const enroll = (sequence: number, reader: number, test = false) =>
    request("POST", "/api/enrollments", {
      sequence_id: sequence,
      subscriber_id: must(readers[reader], "reader").id,
      ...(test ? { test } : {}),
    });
  const status = (id: number, next: string) =>
    request("PUT", `/api/sequences/${id}/status`, { status: next });

  await add("Planned", "draft", { reentry: "always" });
  const paused = await add("Halted", "active", { exit_on: ["bought"] });
  await enroll(paused.id, 0);
  await enroll(paused.id, 1);
  const trial = await enroll(paused.id, 2, true);
  await request("DELETE", `/api/enrollments/${trial.id}`);
  const event = (name: string, reader: number) =>
    request("POST", "/api/subscriber-events", {
      name,
      subscriber: { email: must(readers[reader], "reader").email },
    });
  await event("bought", 1);
  // Started by an event, unlike the others.
  await event("started Halted", 3);
  await status(paused.id, "paused");
  const archived = await add("Closed", "active");
  await enroll(archived.id, 0);
  const stored = await request<{ steps: Array<Record<string, unknown>> } & Record<string, unknown>>(
    "GET",
    `/api/sequences/${archived.id}`,
  );
  await request("PUT", `/api/sequences/${archived.id}`, {
    ...stored,
    steps: stored.steps.slice(0, 1),
  });
  await status(archived.id, "archived");
}

/** A webhook whose receiver failed once and that was then switched off: its delivery stays queued. */
export async function switchOff(request: Request, id: number, body: Record<string, unknown>) {
  const deliveries = () =>
    request<{ results: Array<{ last_error: string | null }> }>(
      "GET",
      `/api/webhooks/${id}/deliveries`,
    );
  await untilState(async () => (await deliveries()).results.some((row) => row.last_error), {
    label: "a failed webhook delivery",
    progress: () => "",
    stallMs: 60_000,
  });
  await request("PUT", `/api/webhooks/${id}`, { ...body, enabled: false });
}

/** Every `table.column=value` the schema of an install allows and no row of it holds. */
export function missingStates(dataDir: string): Array<string> {
  const allowed = new Set<string>();
  const stored = new Set<string>();
  for (const file of new Bun.Glob("**/*.db").scanSync(dataDir)) {
    using db = new Database(join(dataDir, file), { readonly: true });
    const tables = db
      .query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql LIKE '%CHECK%'",
      )
      .all();
    for (const { name, sql } of tables) {
      let read = 0;
      for (const [, column = "", values = ""] of sql.matchAll(
        /\bCHECK\s*\(\s*(?:\w+ IS NULL OR )?(\w+) IN \(([^)]*)\)/g,
      )) {
        read++;
        for (const value of values.split(",")) {
          allowed.add(`${name}.${column}=${value.trim().replaceAll("'", "")}`);
        }
        for (const row of db.query(`SELECT DISTINCT ${column} AS value FROM ${name}`).values()) {
          stored.add(`${name}.${column}=${String(row[0])}`);
        }
      }
      equal(read, sql.match(/\bIN\s*\(/gi)?.length ?? 0, `${name}: a list of values not read`);
    }
  }
  return [...allowed.difference(stored)].sort();
}

// A legacy backup has no instance messages, even when it already has the empty tables.
const sharedState = (state: string) =>
  state.startsWith("inbox_message_state.") || state.startsWith("inbox_evidence_sources.");

/** Every state is stored by at least one project, or named in UNSTORED. */
export function everyStateStored(dataDir: string, cutover: string) {
  const missing = [
    ...missingStates(dataDir).filter((state) => !sharedState(state)),
    ...missingStates(cutover).filter(sharedState),
  ];
  deepStrictEqual(
    missing.filter(
      (state) => !(state in UNSTORED) && !(must(state.split(".")[0], "table") in UNSTORED),
    ),
    [],
    "states no row has: store them (upgrade-states.ts) or add them to UNSTORED",
  );
  equal(missing.length > 0, true, "the schema's states could not be read");
}
