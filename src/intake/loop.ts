import type { App } from "@/app";
import { writeTransaction } from "@/db/transaction";
import { untag } from "@/inbox/mime";
import { parseInChild, parseRoutingHeaders } from "@/inbox/parser";
import { localAddress } from "@/inbox/native-sender";
import type { Delivery, DeliveryMeta, ParserSlot } from "@/inbox/deliver";
import { MailboxReadError, RawChecks } from "@/inbox/files";
import type { RoutedInbox } from "@/inbox/project";
import type { PushPayload } from "@/inbox/types";
import { UnsafeObjectError } from "@/intake/adapter";
import type { Transport } from "@/intake/adapter";
import { objectId, sweepHeaders } from "@/intake/ses";
import { minute, routing, storedVerdicts } from "@/intake/store";
import type { IntakeStore, Row } from "@/intake/store";
import { createLoop } from "@/loops/loop";
import {
  domainChangedSince,
  domainRevision,
  normalizeLocalDomain,
  resolveDomain,
} from "@/projects/domains";
import { HttpError } from "@/server/response";
import type { Settings } from "@/settings/validate";

type MailboxRouting = Omit<RoutedInbox, "slug" | "name" | "unread"> & {
  unread(limit: number): { unread: number };
};
type Route = MailboxRouting & { slug?: string };
export interface OwnerNotification {
  message: string;
  thread: string;
  push: NonNullable<Delivery["push"]>;
}
export type IntakeRouting =
  | {
      mailboxStore: "instance";
      held: () => boolean;
      routing: MailboxRouting;
      enqueueOwnerPush: (notification: OwnerNotification, now: Date) => void;
    }
  | {
      mailboxStore?: "project";
      projects: () => Array<RoutedInbox>;
      projectDeleted: (slug: string) => boolean;
    };

function destination(projects: Array<Route>, address: string) {
  let fallback;
  for (const project of projects) {
    const match = project.mailboxFor(address);
    if (!match) {
      continue;
    }
    const target = { project, ...match };
    if (match.address === address && !match.catchAll) {
      return target;
    }
    if (!fallback || fallback.catchAll) {
      fallback = target;
    }
  }
  return fallback;
}

function* candidates(envelope: Array<string>, visible: Array<string>) {
  yield* envelope;
  yield* visible;
}

function lookup(all: Array<Route>, count: number) {
  const routes =
    count > 1 ? all.map((project) => ({ ...project, mailboxFor: project.mailboxLookup() })) : all;
  return (address: string) => destination(routes, address);
}

function routingKeys(address: string) {
  const base = untag(address);
  const domain = address.slice(address.lastIndexOf("@") + 1);
  return (base === address ? [address, domain] : [address, base, domain]).map((key) =>
    Bun.SHA256.hash(key, "hex"),
  );
}

/** Every copy this message could have had was dropped by a sender block, and nobody else waits. */
function blockedWhole(route: ReturnType<typeof routing>) {
  return !!route.hash && !route.copies.length && !route.envelope.length && !route.remaining.length;
}

function wantedCopy(row: Row, route: ReturnType<typeof routing>) {
  const signed = row.source === "sns" ? new Set(route.envelope) : null;
  return (copy: (typeof route.copies)[number]) =>
    !signed || copy.served.some((address) => signed.has(address));
}

type Approvals = Map<string, { mailbox: string; revision: number }>;

function uncertainty(
  row: Row,
  route: ReturnType<typeof routing>,
  planned: Map<string, NonNullable<ReturnType<typeof destination>>>,
  review: Set<string>,
  approved: Approvals,
  repair: boolean,
) {
  if (row.source !== "sns" || route.sweptAt !== null) {
    return "sweep";
  }
  if (repair || row.discarded) {
    return "recovery";
  }
  if (route.unknownReceipt !== false) {
    return "unknown-receipt";
  }
  if (review.size || approved.size || route.review.length) {
    return "ownership-review";
  }
  // A prior partial delivery cannot prove a fresh grouping, even when it now routes.
  if (
    route.scanPending ||
    route.copies.length ||
    !planned.size ||
    planned.size !== route.envelope.length ||
    new Set(route.envelope).size !== planned.size ||
    !route.envelope.every((address) => planned.has(address))
  ) {
    return "incomplete-envelope";
  }
  return route.envelope.every(localAddress) ? "" : "invalid-recipient";
}

function yieldToServer() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function payload(projects: Array<Route>, slug: string, delivery: Delivery): PushPayload | null {
  const { message, thread, push } = delivery;
  if (!push) {
    return null;
  }
  return {
    id: message,
    title: push.from.name || push.from.address,
    body: [push.subject, push.snippet].filter(Boolean).join(" — ").slice(0, 300),
    url: `/_/inbox/${slug}/t/${thread}`,
    tag: message,
    badge: projects.reduce((n, p) => n + p.unread(0).unread, 0),
  };
}

class Repair {
  repaired = 0;
  delivered = 0;
  skipped = 0;
  failed = 0;
  reasons: Array<string> = [];
  record(kind: "failed" | "skipped", reason: string) {
    this[kind]++;
    if (!this.reasons.includes(reason)) {
      this.reasons.push(reason);
    }
  }
}

class DamagedDuplicateError extends Error {
  constructor() {
    super(
      "The mailbox copy is missing or damaged and S3 holds a different original. Restore the mailbox file from a backup.",
    );
  }
}

async function checkedCopy(
  checks: RawChecks,
  project: Route,
  mailbox: string,
  digest: string,
  expected?: string,
) {
  let state = project.copyState(checks, mailbox, digest, expected);
  if ("verify" in state) {
    await state.verify();
    state = project.copyState(checks, mailbox, digest, expected);
  }
  if (state.kind === "duplicate" && !state.stored) {
    throw new DamagedDuplicateError();
  }
  return state;
}

export function intakeLoops(
  options: IntakeRouting & {
    app: Pick<App, "db" | "clock" | "logger">;
    store: IntakeStore;
    parser: ParserSlot;
    active: () => boolean;
    settings: () => Settings;
    storage: () => Transport;
    attention: (line: string) => void;
  },
) {
  const { app, store, settings, storage, attention } = options;
  const instance = options.mailboxStore === "instance";
  const active = () => options.active() && (!instance || !options.held());
  const projects = (): Array<Route> => (instance ? [options.routing] : options.projects());
  const projectDeleted = (slug: string | undefined) =>
    !instance && slug !== undefined && options.projectDeleted(slug);
  const recorded = (live: Array<Route>, slug: string | undefined): Route | undefined =>
    instance ? options.routing : live.find((p) => p.slug === slug);
  const { db, clock, logger } = app;
  let running: Promise<boolean> | undefined;
  const keepDays = () => Number(settings()["inbox.s3_keep_days"]);
  let nextSweep = 0;
  let configuration = 0;

  function readHeaders(raw: Uint8Array) {
    return options.parser.run(false, async () => {
      const { from, subject } = await parseInChild(raw.slice(0, 256 * 1024), clock);
      return { from, subject };
    });
  }

  function ownershipReview(
    row: Row,
    route: ReturnType<typeof routing>,
    addresses: Array<string>,
    visible: Array<string> = [],
  ) {
    const discovered = route.sweptAt ?? row.created_at;
    const since = route.unknownReceipt
      ? ""
      : row.received_at < discovered
        ? row.received_at
        : discovered;
    const single =
      addresses.length + visible.length === 1 ? (addresses[0] ?? visible[0]) : undefined;
    const keys = single ? routingKeys(single) : undefined;
    // Only the initial visible header list can be as large as the original.
    const digests =
      keys ?? (visible.length ? undefined : [...new Set(addresses.flatMap(routingKeys))]);
    const released = new Set(store.retiredSince(since, digests));
    const previous =
      route.unknownReceipt && !instance ? new Map<string, { project: string; at: string }>() : null;
    const assigned = new Map<string, { start: string; project: string }>();
    for (const project of projects()) {
      for (const { digest, assigned_at, released_at } of project.routingHistory(since, digests)) {
        if (released_at && released_at >= since) {
          if (previous && !previous.has(digest)) {
            previous.set(digest, { project: project.slug ?? digest, at: released_at });
          } else {
            released.add(digest);
          }
        }
        if (assigned_at) {
          assigned.set(digest, { start: assigned_at, project: project.slug ?? digest });
        }
      }
    }
    const transfers = new Map<string, boolean>();
    return (address: string) => {
      if (instance) {
        const domain = address.slice(address.lastIndexOf("@") + 1);
        let moved = transfers.get(domain);
        if (moved === undefined) {
          moved = !!normalizeLocalDomain(domain) && domainChangedSince(db, domain, since);
          transfers.set(domain, moved);
        }
        if (moved) {
          return true;
        }
      }
      let first;
      const path = keys ?? routingKeys(address);
      for (const digest of path) {
        if (released.has(digest)) {
          return true;
        }
        const owner = assigned.get(digest);
        const prior = previous?.get(digest);
        if (prior) {
          // Removing a more specific address can leave the same project in continuous control.
          const fallback = assigned.get(path.at(-1) ?? "");
          const current = path.map((key) => assigned.get(key)).find(Boolean);
          if (
            fallback?.project !== prior.project ||
            fallback.start >= prior.at ||
            current?.project !== prior.project
          ) {
            return true;
          }
        }
        if (!owner) {
          continue;
        }
        // A continuously owned exact address masks the base and catch-all. A newly
        // assigned address may have displaced a fallback that owned it earlier.
        if (owner.start < since) {
          return !!first && first.project !== owner.project;
        }
        if (!first || owner.start < first.start) {
          if (first && first.project !== owner.project) {
            return true;
          }
          first = owner;
        }
      }
      return !route.unknownReceipt && !!first && first.start < discovered;
    };
  }

  function outstandingReview(row: Row, route: ReturnType<typeof routing>) {
    const review = new Set(route.review);
    if (review.size < route.remaining.length) {
      const changed = ownershipReview(row, route, route.remaining);
      for (const address of route.remaining) {
        if (changed(address)) {
          review.add(address);
        }
      }
    }
    return review;
  }

  async function groupRecipients(
    check: () => void,
    envelope: Array<string>,
    visible: Array<string>,
    review: Set<string>,
    approved: Approvals,
    changed: ReturnType<typeof ownershipReview> | null,
    signed: boolean,
  ) {
    const find = lookup(projects(), envelope.length + visible.length);
    const groups = new Map<string, { first: string; addresses: Set<string> }>();
    const planned = new Map<string, NonNullable<ReturnType<typeof destination>>>();
    // A previous owner makes a visible address local even while it has no mailbox.
    const required = new Set(envelope);
    let scanned = 0;
    for (const address of candidates(envelope, visible)) {
      if (++scanned % 1024 === 0) {
        await yieldToServer();
        check();
      }
      if (!address) {
        continue;
      }
      const target = find(address);
      if (changed?.(address)) {
        review.add(address);
      }
      if (target && approved.get(address)?.mailbox === target.mailbox) {
        review.delete(address);
      }
      if (review.has(address)) {
        required.add(address);
        continue;
      }
      if (!target) {
        continue;
      }
      required.add(address);
      if (signed) {
        planned.set(address, target);
      }
      const group = groups.get(target.mailbox);
      if (group) {
        group.addresses.add(address);
      } else {
        groups.set(target.mailbox, { first: address, addresses: new Set([address]) });
      }
    }
    return { groups, remaining: [...required], planned };
  }

  async function deliver(
    row: Row,
    raw: Uint8Array,
    checks: RawChecks,
    repair?: Repair,
    approved: Approvals = new Map(),
  ) {
    const version = configuration;
    const check = () => {
      if (!active() || version !== configuration || !store.current(row)) {
        throw new Error("Intake changed");
      }
    };
    check();
    const route = routing(row);
    if (repair && blockedWhole(route)) {
      return true;
    }
    const digest = Bun.SHA256.hash(raw, "hex");
    if (
      (repair && (!route.hash || !route.copies.length)) ||
      (route.hash && route.hash !== digest)
    ) {
      throw new Error("Missing delivery record or changed original");
    }
    const expiry = repair && row.repair !== "queued";
    const served = new Set(route.copies.flatMap((copy) => copy.served));
    let verdicts = storedVerdicts(row);
    let headers;
    let visible: Array<string> = [];
    if (row.source === "sweep" && (!expiry || route.scanPending)) {
      const ses = sweepHeaders(raw);
      verdicts = ses.verdicts;
      if (repair || !route.remaining.length) {
        headers = await options.parser.run(false, () => parseRoutingHeaders(ses.headers, clock));
        if (headers.failed || !headers.visibleRecipients) {
          return null;
        }
        route.envelope = ses.recipients;
        route.remaining = [...new Set([...route.remaining, ...ses.recipients])];
        visible = headers.visibleRecipients.filter((address) => !served.has(address));
      }
    }
    const required = route.remaining.filter((address) => !served.has(address));
    const review = new Set(route.review);
    const signed = row.source === "sns" && route.sweptAt === null;
    const grouped = await groupRecipients(
      check,
      required,
      visible,
      review,
      approved,
      required.length || visible.length ? ownershipReview(row, route, required, visible) : null,
      signed,
    );
    const { groups, planned } = grouped;
    let remaining = grouped.remaining;
    const uncertain = uncertainty(row, route, planned, review, approved, !!repair);
    // The full envelope stays local for beforeCommit; blocked addresses leave the saved route
    // below, so recovery never waits for a copy that will never exist.
    const fullEnvelope = route.envelope;
    route.review = [...review];
    route.remaining = remaining;
    // Sender rules (#399 blocks, #402 mutes) run here, after routing is known and before any
    // mailbox copy: a blocked copy is dropped with a journal hit, a muted copy goes on to be
    // delivered to archive with no push, and the other copies go on normally. A repair never
    // rechecks a copy already delivered (retroaction is #398, not this), but a mailbox it would
    // serve for the first time is checked, so it cannot bring back what a block dropped.
    const copied = new Set(route.copies.map((copy) => copy.mailbox));
    const undelivered = [...groups].filter(([mailbox]) => !repair || !copied.has(mailbox));
    const muted = new Set<string>();
    if ((undelivered.length || (!repair && remaining.length)) && store.blocks.active()) {
      const from = (await readHeaders(raw).catch(() => null))?.from.address ?? "";
      check();
      const candidates = [
        ...(row.envelope_from ? [{ source: "envelope" as const, address: row.envelope_from }] : []),
        { source: "from" as const, address: from },
      ];
      const dropped = new Set<string>();
      // Asked for no project and no mailbox, only a block for the whole instance answers.
      const general = repair
        ? null
        : store.blocks.match(candidates, { projects: new Set(), mailbox: "" });
      const everywhere = general?.block.action === "block";
      if (general && everywhere && !groups.size) {
        store.blocks.recordHit(general, row.ses_id, "");
      }
      for (const [mailbox, group] of undelivered) {
        const targetProjects = new Set<string>();
        if (instance) {
          for (const address of group.addresses) {
            const slug = resolveDomain(db, address.slice(address.lastIndexOf("@") + 1))?.slug;
            if (slug) {
              targetProjects.add(slug);
            }
          }
        } else {
          const slug = destination(projects(), group.first)?.project.slug;
          if (slug) {
            targetProjects.add(slug);
          }
        }
        const hit = store.blocks.match(candidates, { projects: targetProjects, mailbox });
        if (!hit) {
          continue;
        }
        store.blocks.recordHit(hit, row.ses_id, mailbox);
        if (hit.block.action === "mute") {
          // Muted, not dropped: the copy is delivered below with `muted` set, which files it in
          // archive without push (a virus verdict still files spam there, in the mailbox store).
          muted.add(mailbox);
          continue;
        }
        groups.delete(mailbox);
        // The blocked addresses stay in `planned`: a surviving copy's beforeCommit still
        // verifies the whole signed envelope is unchanged.
        for (const address of group.addresses) {
          review.delete(address);
          dropped.add(address);
        }
        remaining = remaining.filter((address) => !group.addresses.has(address));
      }
      // A narrower block says nothing about the recipients it does not cover: one without a mailbox,
      // or whose ownership needs review, still waits in Undelivered mail.
      if (everywhere) {
        for (const address of remaining.filter(
          (a) => ![...groups.values()].some((g) => g.addresses.has(a)),
        )) {
          review.delete(address);
          dropped.add(address);
        }
        remaining = remaining.filter((address) => !dropped.has(address));
      }
      route.remaining = remaining;
      route.review = [...review];
      route.envelope = fullEnvelope.filter((address) => !dropped.has(address));
      if (!groups.size && !route.copies.length && !remaining.length) {
        check();
        if (row.source === "sweep" && !everywhere) {
          // The sweep knows only the visible recipients. The original stays for the keep period, so
          // a late signed notice can still name one this block doesn't cover.
          route.hash = digest;
          return store.record(row, route, null, false, keepDays() > 0, verdicts);
        }
        return store.blocked(row) > 0;
      }
    }
    if (repair && (remaining.length || route.scanPending)) {
      check();
      route.scanPending = false;
      store.saveRepairProgress(row, route);
    }
    const copies = new Map(route.copies.map((copy) => [copy.mailbox, copy]));
    const mailboxes = new Set(groups.keys());
    if (repair) {
      const wanted = wantedCopy(row, route);
      for (const copy of route.copies) {
        if (wanted(copy)) {
          mailboxes.add(copy.mailbox);
        } else {
          repair.record("skipped", "Outside the signed envelope.");
        }
      }
    }
    let failure = "";
    for (const mailbox of mailboxes) {
      await yieldToServer();
      check();
      const group = groups.get(mailbox);
      const target = group && destination(projects(), group.first);
      const prior = copies.get(mailbox);
      let copy = prior;
      const project = prior ? recorded(projects(), prior.project) : target?.project;
      if (!project && prior && projectDeleted(prior.project)) {
        repair?.record("skipped", "Project deleted.");
        continue;
      }
      if (!project || (group && target?.mailbox !== mailbox)) {
        failure ||= "Retrying";
        repair?.record("failed", project ? "Recipient changed." : "Project unavailable.");
        continue;
      }
      store.matched(row);
      let notification: Parameters<IntakeStore["record"]>[2] = null;
      try {
        const state = await checkedCopy(checks, project, mailbox, digest, copy?.message);
        check();
        let message = "uuid" in state ? state.uuid : (copy?.message ?? "");
        if (state.kind === "report" && (repair || !instance || !group)) {
          repair?.record("skipped", "Report already processed.");
        } else if (state.kind === "deleted" || state.kind === "mailbox_deleted") {
          repair?.record(
            "skipped",
            state.kind === "deleted" ? "Permanently deleted copy." : "Mailbox deleted.",
          );
        } else if (repair && state.kind === "duplicate") {
          repair.record("skipped", "Duplicate of another original.");
        } else if (!state.stored || !copy || (repair && (!expiry || copy.repairFailed))) {
          const existing =
            state.kind === "present" && (repair || !state.stored) ? state.uuid : undefined;
          if (
            copy &&
            ((existing && existing !== copy.message) || (instance && state.kind === "missing"))
          ) {
            throw new Error("Repair target changed");
          }
          const reason = uncertain || (copy || existing ? "recovery" : "");
          const meta: DeliveryMeta = {
            mailbox,
            sourceDigest: digest,
            swept: row.source === "sweep",
            ...(existing
              ? { repair: existing }
              : { deliveredTo: target?.address ?? copy?.served[0] ?? "" }),
            receivedAt: new Date(row.received_at),
            verdicts,
            beforeCommit() {
              check();
              if (!store.canCommit(row)) {
                throw new Error("Intake source or lease changed");
              }
              if (group) {
                const addresses = reason ? [...group.addresses] : fullEnvelope;
                const current = lookup(projects(), addresses.length);
                const revision = instance && approved.size ? domainRevision(db) : 0;
                const changed = signed
                  ? ownershipReview(row, route, addresses)
                  : ownershipReview(row, route, [], addresses);
                for (const address of addresses) {
                  const resolved = current(address);
                  const match = planned.get(address);
                  if (
                    !resolved ||
                    (match
                      ? resolved.mailbox !== match.mailbox ||
                        resolved.project.slug !== match.project.slug ||
                        resolved.address !== match.address ||
                        resolved.catchAll !== match.catchAll
                      : resolved.mailbox !== mailbox || resolved.project.slug !== project.slug)
                  ) {
                    throw new Error("Recipient changed");
                  }
                  const approval = approved.get(address);
                  if (
                    approval
                      ? approval.mailbox !== resolved.mailbox || approval.revision !== revision
                      : changed(address)
                  ) {
                    throw new Error("Address ownership changed");
                  }
                }
              }
              const current = project.copyState(checks, mailbox, digest, existing);
              if (current.kind === "deleted" || current.kind === "mailbox_deleted") {
                throw new Error("Copy was deleted during delivery");
              }
            },
          };
          if (muted.has(mailbox)) {
            meta.muted = true;
            meta.folder = "archive";
          }
          if (instance) {
            meta.evidence = {
              state: reason ? "unknown" : "complete",
              origin: "ses",
              reason: reason || "signed-envelope",
              source: row.ses_id,
              digest,
              matches:
                signed && group
                  ? Array.from(group.addresses, (recipient) => {
                      const match = planned.get(recipient);
                      return match && !match.catchAll && match.address !== recipient
                        ? { recipient, identity: match.address }
                        : { recipient };
                    })
                  : [],
            };
          }
          const delivery = await project.deliver(raw, meta);
          message = delivery.message;
          if (!(await checkedCopy(checks, project, mailbox, digest, message)).stored) {
            throw new Error("Missing mailbox source");
          }
          if (repair) {
            if (existing && existing === copy?.message) {
              repair.repaired++;
            } else {
              repair.delivered++;
            }
          } else if (instance && delivery.push) {
            const owner = { message, thread: delivery.thread, push: delivery.push };
            notification = (now) => options.enqueueOwnerPush(owner, now);
          } else if (!instance && project.slug) {
            const push = payload(projects(), project.slug, delivery);
            if (push) {
              notification = { slug: project.slug, push };
            }
          }
        }
        if (!copy) {
          copy = {
            mailbox,
            message,
            served: [],
          };
          if (!instance && project.slug) {
            copy.project = project.slug;
          }
          route.copies.push(copy);
        } else if (message !== copy.message || copy.repairFailed) {
          copy.message = message;
          delete copy.repairFailed;
          if (!group) {
            store.saveRepairProgress(row, route);
          }
        }
      } catch (error) {
        check();
        if (error instanceof DamagedDuplicateError || error instanceof MailboxReadError) {
          failure = error.message + " Retrying.";
          repair?.record("failed", error.message);
        } else {
          failure ||= "Retrying";
          repair?.record(
            "failed",
            "Could not commit the mailbox copy. Check storage and release any project restore hold.",
          );
        }
        continue;
      }
      if (!group) {
        continue;
      }
      // An alias can move while the project parses and writes its copy.
      const owner = lookup(projects(), group.addresses.size);
      let regroup = false;
      for (const address of group.addresses) {
        if (owner(address)?.mailbox === mailbox) {
          copy.served.push(address);
          served.add(address);
        } else {
          regroup = true;
        }
      }
      route.remaining = route.remaining.filter((address) => !served.has(address));
      if (repair) {
        check();
        store.saveRepairProgress(row, route);
        if (regroup) {
          repair.record("failed", "Recipient changed.");
        }
        continue;
      }
      route.hash = digest;
      if (!store.record(row, route, notification, regroup, keepDays() > 0, verdicts)) {
        return false;
      }
    }
    if (repair) {
      check();
      if (review.size || (!failure && route.remaining.length)) {
        headers ??= await readHeaders(raw);
        check();
        store.hold(row, route, headers.from, headers.subject, false, repair);
      }
      return true;
    }
    if (failure) {
      check();
      store.retry(row, false, failure);
      return false;
    }
    if (route.remaining.length || !route.copies.length) {
      headers ??= await readHeaders(raw);
      if (store.current(row)) {
        const ready = route.remaining
          .filter((a) => !review.has(a))
          .some(lookup(projects(), route.remaining.length));
        store.hold(row, route, headers.from, headers.subject, ready);
      }
      return false;
    }
    if (!groups.size) {
      // The signed envelope may have left only recipients already served by a sweep.
      route.hash = digest;
      return store.record(row, route, null, false, keepDays() > 0, verdicts);
    }
    return true;
  }

  function transport(row: Row) {
    const current = settings();
    if (
      !active() ||
      row.bucket !== current["inbox.s3_bucket"] ||
      objectId(row.object_key, String(current["inbox.s3_prefix"])) !== row.ses_id
    ) {
      throw new Error("Intake configuration changed");
    }
    return storage();
  }

  function needsRecovery(
    row: Row,
    checks: RawChecks,
    {
      pending,
      originalMissing,
    }: {
      pending?: Array<() => Promise<void>>;
      originalMissing?: boolean;
    } = {},
  ) {
    if (row.discarded && row.recipients_json === "[]") {
      return false;
    }
    const route = routing(row);
    if (blockedWhole(route)) {
      return false;
    }
    if (!route.hash || !route.copies.length) {
      throw new Error("Incomplete delivery record");
    }
    if (route.remaining.length || (!originalMissing && route.scanPending)) {
      return true;
    }
    const served = new Set(route.copies.flatMap((copy) => copy.served));
    if (route.envelope.some((a) => !served.has(a))) {
      throw new Error("Unserved envelope recipient");
    }
    const wanted = wantedCopy(row, route);
    const live = projects();
    for (const copy of route.copies) {
      if (!wanted(copy)) {
        continue;
      }
      const project = recorded(live, copy.project);
      if (!project) {
        if (projectDeleted(copy.project)) {
          continue;
        }
        throw new Error("Project unavailable");
      }
      const state = project.copyState(
        checks,
        copy.mailbox,
        route.hash,
        copy.message,
        originalMissing,
      );
      if (!originalMissing && state.kind === "present" && copy.repairFailed) {
        return true;
      }
      if (!state.stored) {
        if (pending && "verify" in state) {
          pending.push(state.verify);
        } else {
          return true;
        }
      }
    }
    return false;
  }

  async function settleMissingOriginal(row: Row, checks: RawChecks) {
    // A requested reparse cannot run without S3. Check what is actually on disk.
    const version = configuration;
    let complete = false;
    try {
      const pending: Array<() => Promise<void>> = [];
      if (!needsRecovery(row, checks, { pending, originalMissing: true })) {
        for (const verify of pending) {
          await verify();
        }
        complete = !needsRecovery(row, checks, { originalMissing: true });
      }
    } catch {
      // An unreadable project or file needs the same operator attention as a missing copy.
    }
    if (!active() || configuration !== version) {
      throw new Error("Intake changed");
    }
    if (store.current(row)) {
      if (complete) {
        store.done(row);
      } else {
        store.missingOriginal(row);
      }
    }
  }

  async function repairCopies(row: Row, checks: RawChecks, approved?: Approvals) {
    if (!active()) {
      throw new Error("Intake changed");
    }
    const report = new Repair();
    const version = configuration;
    const route = routing(row);
    const { copies } = route;
    if (
      !route.remaining.length &&
      !route.scanPending &&
      copies.length &&
      copies.every((copy) => projectDeleted(copy.project))
    ) {
      for (const _copy of copies) {
        report.record("skipped", "Project deleted.");
      }
      return report;
    }
    if (row.repair === "queued") {
      // An explicit repair also owes the parsed body and attachments, even with intact raw mail.
      const wanted = wantedCopy(row, route);
      for (const copy of copies) {
        if (wanted(copy)) {
          copy.repairFailed = true;
        }
      }
      if (row.source === "sweep") {
        route.scanPending = true;
      }
      store.saveRepairProgress(row, route);
    }
    let missing = false;
    let reason = "Could not read the original from S3. Check the connection.";
    try {
      const raw = await transport(row).read(row.object_key);
      if (!raw) {
        missing = true;
      } else if (active() && configuration === version && store.current(row)) {
        reason =
          "The original changed or its delivery record is incomplete. Check the S3 key and restore the original bytes.";
        if (!(await deliver(row, raw, checks, report, approved))) {
          report.record("failed", "Could not read the original recipients.");
        }
      }
    } catch {
      report.record("failed", reason);
    }
    if (!active() || configuration !== version) {
      throw new Error("Intake changed");
    }
    if (missing && store.current(row)) {
      await settleMissingOriginal(row, checks);
      return null;
    }
    return report;
  }

  async function process(row: Row, approved?: Approvals) {
    const version = configuration;
    const checks = new RawChecks();
    let delivered = row.state === "delivered" || row.state === "kept";
    try {
      if (row.state === "kept" && row.repair === "queued") {
        const result = await repairCopies(row, checks, approved);
        return !!result && store.current(row) && store.finishRepair(row, result);
      }
      if (row.state === "unrouted") {
        const { remaining, review } = routing(row);
        const blocked = new Set(approved ? [] : review);
        if (remaining.filter((a) => !blocked.has(a)).some(lookup(projects(), remaining.length))) {
          store.matched(row);
        } else if (!approved && remaining.length) {
          store.park(row);
          return false;
        }
      }
      if (!delivered) {
        const raw = await transport(row).read(row.object_key);
        if (!store.current(row)) {
          return false;
        }
        if (!active()) {
          throw new Error("Intake changed");
        }
        if (!raw) {
          store.missing(row);
          return false;
        }
        const result = await deliver(row, raw, checks, undefined, approved);
        if (result === null) {
          if (store.current(row)) {
            store.matched(row);
            store.retry(row, version !== configuration, "Could not read all recipients. Retrying.");
          }
          return false;
        }
        delivered = result;
        if (!delivered || row.state === "kept") {
          return delivered;
        }
      }
      let finished = store.finished(row, keepDays());
      if (!finished) {
        return delivered;
      }
      const pending: Array<() => Promise<void>> = [];
      let recover = needsRecovery(finished, checks, { pending });
      if (!recover && pending.length) {
        for (const verify of pending) {
          await verify();
        }
        if (!active()) {
          throw new Error("Intake changed");
        }
        finished = store.finished(row, keepDays());
        if (!finished) {
          return delivered;
        }
        recover = needsRecovery(finished, checks);
      }
      if (recover) {
        const report = await repairCopies(finished, checks);
        if (!report) {
          return false;
        }
        if (!active()) {
          throw new Error("Intake changed");
        }
        finished = store.finished(row, keepDays());
        if (!finished) {
          return delivered;
        }
        if (!report.failed && needsRecovery(finished, checks)) {
          report.record("failed", "Could not verify the stored mailbox copy.");
        }
        if (report.failed) {
          if (finished.error !== "repair" || finished.attempts === 1n) {
            attention(
              `SES ${row.ses_id} stays in S3. Could not restore a missing copy. ${report.reasons.join(" ")}`,
            );
          }
          store.retry(finished, false, "repair", report);
          return false;
        }
        store.recovered(finished, report);
      } else if (finished.error === "repair") {
        store.recovered(finished, new Repair());
      }
      try {
        await transport(row).remove(row.object_key);
      } catch (error) {
        if (active() && (!["delivered", "kept"].includes(row.state) || row.error !== "Retrying")) {
          attention(
            `SES ${row.ses_id} could not be deleted from S3. Check s3:DeleteObject. Retrying.`,
          );
        }
        throw error;
      }
      store.done(row);
    } catch (error) {
      try {
        if (!store.leased(row)) {
          return false;
        }
        if (error instanceof UnsafeObjectError) {
          store.unsafe(row, error);
        } else if (error instanceof MailboxReadError) {
          const report = new Repair();
          report.record("failed", error.message);
          if (row.error !== "repair") {
            attention(`SES ${row.ses_id} stays in S3. ${error.message}`);
          }
          store.retry(row, false, "repair", report);
        } else {
          store.retry(row, version !== configuration);
        }
      } catch {
        attention(`SES ${row.ses_id} could not record a retry. The lease will expire.`);
      }
    }
    return delivered;
  }
  function run(id: bigint, manual: boolean) {
    if (!active()) {
      throw new HttpError(503, "Receiving mail is on hold.");
    }
    if (running) {
      throw new HttpError(409, "An inbound message is being processed. Try again shortly.");
    }
    let approved: Approvals | undefined;
    if (manual) {
      const pending = store.forRetry(id);
      if (!pending) {
        throw new HttpError(409, "The message is no longer waiting or is being processed.");
      }
      const review = outstandingReview(pending, routing(pending));
      if (pending.state === "pending" && !review.size) {
        throw new HttpError(409, "This message is already retrying automatically.");
      }
      approved = new Map();
      const revision = instance ? domainRevision(db) : 0;
      const find = lookup(projects(), review.size);
      for (const address of review) {
        const target = find(address);
        if (target) {
          approved.set(address, { mailbox: target.mailbox, revision });
        }
      }
    }
    const row = store.claim(id, manual);
    if (!row) {
      throw new HttpError(409, "The message is no longer waiting or is being processed.");
    }
    running = process(row, approved).finally(() => {
      running = undefined;
      delivery.wake();
    });
    return running;
  }
  const base = { db, clock, logger, batchSize: 1, leaseMs: 2 * minute };
  const delivery = createLoop({
    ...base,
    intervalMs: minute,
    claim(now) {
      if (running || !active()) {
        return [];
      }
      const row = store.due(now.toISOString(), keepDays());
      return row ? [row.id] : [];
    },
    async process(id: bigint) {
      try {
        await run(id, false);
      } catch {
        attention("Could not claim inbound mail. Retrying.");
        try {
          store.deferClaim(id);
        } catch {
          await clock.sleep(1000, stop.signal).catch(() => {});
        }
      }
    },
  });
  const stop = new AbortController();
  const sweep = createLoop({
    ...base,
    intervalMs: 5 * minute,
    claim(now) {
      if (!active() || now.getTime() < nextSweep) {
        return [];
      }
      nextSweep = now.getTime() + 5 * minute;
      return [now.getTime()];
    },
    async process(now: number) {
      try {
        const cutoff = now - 70 * minute;
        store.maintain(keepDays());
        const current = settings();
        const bucket = String(current["inbox.s3_bucket"]);
        const prefix = String(current["inbox.s3_prefix"]);
        const client = storage();
        let token;
        do {
          const page = await client.list(token);
          if (
            !active() ||
            settings()["inbox.s3_bucket"] !== bucket ||
            settings()["inbox.s3_prefix"] !== prefix
          ) {
            return;
          }
          writeTransaction(db, () => {
            for (const { key, modified } of page.objects) {
              const id = objectId(key, prefix);
              if (id && modified.getTime() < cutoff) {
                store.insert(
                  {
                    id,
                    key,
                    bucket,
                    received: modified,
                    recipients: [],
                    verdicts: {},
                    envelopeFrom: "",
                  },
                  "sweep",
                );
              }
            }
          });
          delivery.wake();
          token = page.next;
        } while (token && active());
        if (!token && active() && current === settings()) {
          store.swept(cutoff);
        }
      } catch {
        if (active()) {
          attention("Could not sweep the S3 inbox. Check the connection in instance settings.");
          try {
            store.sweepFailed();
          } catch {
            attention("Could not record the S3 listing failure.");
          }
        }
      }
    },
  });
  return {
    wake: () => delivery.wake(),
    addressesChanged() {
      store.addressesChanged();
      delivery.wake();
    },
    retry: (id: bigint) => run(id, true),
    outstandingReview,
    discard(id: bigint) {
      const discarded = store.discard(id, (addresses) =>
        addresses.some(lookup(projects(), addresses.length)),
      );
      delivery.wake();
      return discarded;
    },
    configure() {
      configuration++;
      store.configure();
      nextSweep = 0;
      sweep.wake();
      delivery.wake();
    },
    start(fail: (error: unknown) => void) {
      try {
        store.configure();
        store.recover();
      } catch {
        attention("Could not reschedule interrupted inbox deliveries. Their leases will expire.");
      }
      for (const loop of [delivery, sweep]) {
        void loop.done.catch(fail);
        loop.start();
      }
    },
    async stop() {
      stop.abort();
      await Promise.all([delivery.stop(), sweep.stop(), running]);
    },
  };
}
