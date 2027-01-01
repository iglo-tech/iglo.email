import { scopedImportRoutes } from "@/inbox/instance-import-api";
import { scopedMailboxRoutes } from "@/inbox/scoped-mailboxes";
import { ownerFilterHitRoutes } from "@/inbox/owner-filter-hits";
import { ownerSpamSampleRoutes } from "@/inbox/owner-spam-samples";
import { scopedDraftRoutes } from "@/inbox/scoped-drafts";
import { createLoop } from "@/loops/loop";
import { PURGE_INTERVAL_MS } from "@/loops/purge";
import { mountInboxAgent } from "@/inbox/agent";
import { AgentTokens } from "@/inbox/agent-tokens";
import { scopedWriteRoutes } from "@/inbox/scoped-write-api";
import { ScopedInboxWrites } from "@/inbox/scoped-writes";
import type { Router } from "@/server/router";
import type { Authentication } from "@/users/auth";
import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { App } from "@/app";
import type { InstanceBudgets } from "@/projects/budgets";
import { domainRevision, domainProjects, resolveDomain } from "@/projects/domains";
import { HttpError } from "@/server/response";
import type { RequestContext } from "@/server/context";
import type { InstanceAuth } from "@/users/instance-auth";
import { holdRecord, sendingHeld } from "@/settings/hold";
import { inboxOff, inboxOn } from "@/inbox/switch";
import type { InboxScope } from "@/inbox/scope";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { scopedReadRoutes } from "@/inbox/scoped-api";
import { createRenderer } from "@/inbox/renderer";
import type { ImportDownloads } from "@/inbox/imap-import";
import {
  InboxStore,
  instanceMailGeneration,
  checkInstanceInbox,
  hasInboxData,
} from "@/inbox/store";
import { createInboxPurge } from "@/inbox/purge";
import type { ParserSlot } from "@/inbox/deliver";
import type { SenderBlock, SenderBlockRetroactive } from "@/inbox/types";
import { createDelivery } from "@/inbox/deliver";
import { filterModesOf } from "@/inbox/filter";
import { filterBrandsOf } from "@/inbox/brands";
import { defaultVolumeAddress, defaultVolumeDomain, volumeLimit } from "@/inbox/volume";
import { answerInbox, createInboxApi } from "@/inbox/api";
import { createInstanceImport } from "@/inbox/instance-import";
import { createInboxImport } from "@/inbox/import-routes";
import type { Settlement } from "@/inbox/store";
import type { InstanceSettingsReader } from "@/settings/instance";

async function createProjectInbox(
  options: Omit<Parameters<typeof createInboxApi>[0], "store" | "importer"> & {
    settings: InstanceSettingsReader;
    parser: ParserSlot;
    downloads: ImportDownloads;
  },
) {
  const { app, instance } = options;
  if (!app.db.query("SELECT 1 FROM inbox_state WHERE id=1").get()) {
    throw new Error("Missing legacy Inbox state");
  }
  const store = new InboxStore(
    app.db,
    app.bootstrap.dataDir,
    app.clock,
    (address) => instance?.heldElsewhere(address, false) ?? false,
    () => filterBrandsOf(options.settings.read()["inbox.filter.brands"]),
  );
  await store.prepare();
  const purge = createInboxPurge(store, app.logger);
  const deliver = createDelivery(store, undefined, options.parser, {
    attention: (message) => app.logger.error(message),
    modes: () => filterModesOf(options.settings.read()["inbox.filter.rules"]),
    brands: () => filterBrandsOf(options.settings.read()["inbox.filter.brands"]),
    volume: () => ({
      address: volumeLimit(
        options.settings.read()["inbox.filter.volume_address_24h"],
        defaultVolumeAddress,
      ),
      domain: volumeLimit(
        options.settings.read()["inbox.filter.volume_domain_24h"],
        defaultVolumeDomain,
      ),
    }),
  });
  const importer = createInboxImport({ ...options, store, deliver });
  const sendsMail = () => store.sendsMail();
  return {
    ses: {
      slug: options.slug,
      sendsMail,
      outbound: (id: string) => store.outbound(id),
      settle: (uuid: string, outcome: Settlement) => store.settle(uuid, outcome),
      unread: () => store.unread(0).unread,
      push: options.instance?.push,
    },
    copyState: store.copyState.bind(store),
    routingHistory: (since: string, digests?: Array<string>) =>
      store.routingHistory(since, digests),
    mailboxLookup: () => store.mailboxLookup(),
    mailboxFor: (address: string) => store.mailboxFor(address),
    hasDomain: (domain: string) => store.hasDomain(domain),
    deliver,
    retroactiveBlock: (
      rule: Pick<SenderBlock, "kind" | "value" | "scope_kind" | "scope_id">,
      target: SenderBlockRetroactive,
    ) =>
      rule.scope_kind === "project" && rule.scope_id !== options.slug
        ? Promise.resolve({ moved: 0, deleted: 0, skipped: 0 })
        : store.retroactiveBlock(
            rule.kind,
            rule.value,
            rule.scope_kind === "mailbox" ? rule.scope_id : undefined,
            target,
          ),
    unread: (limit: number) => store.unread(limit),
    sendsMail,
    handle: createInboxApi({ ...options, store, importer }),
    recover: () => store.recover(),
    start(fail: (error: unknown) => void) {
      void purge.done.catch(() => fail(new Error("Inbox purge failed")));
      purge.start();
    },
    async stop() {
      store.stop();
      await Promise.all([purge.stop(), importer.stop()]);
    },
  };
}
export type ProjectInbox = Awaited<ReturnType<typeof createProjectInbox>>;
export type RoutedInbox = Pick<
  ProjectInbox,
  | "mailboxFor"
  | "mailboxLookup"
  | "deliver"
  | "retroactiveBlock"
  | "unread"
  | "copyState"
  | "routingHistory"
> & {
  slug: string;
  name: string;
};

function refuseInboxFiles(root: string) {
  const dir = join(root, "inbox");
  const files = lstatSync(dir, { throwIfNoEntry: false });
  if (files && (!files.isDirectory() || readdirSync(dir).length)) {
    throw new Error("Mixed instance and project Inbox files");
  }
}
export function checkProjectInbox(db: Database, root: string) {
  refuseInboxFiles(root);
  if (hasInboxData(db)) {
    throw new Error("Mixed instance and project Inbox data");
  }
}

function validInstant(value: string) {
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value;
}

export function verifiedInboxGeneration(db: Database) {
  const marker = instanceMailGeneration(db);
  if (marker === null) {
    return null;
  }
  const hold = holdRecord(db);
  if (
    !hold ||
    !validInstant(hold.since) ||
    (hold.releasedAt !== null && !validInstant(hold.releasedAt)) ||
    !db
      .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inbox_composition_roots'")
      .get() ||
    !db.query("SELECT 1 FROM inbox_access_revision WHERE id=1").get() ||
    db.query("PRAGMA foreign_key_check").get()
  ) {
    throw new Error("Unverified instance Inbox generation");
  }
  checkInstanceInbox(db);
  return marker;
}

export function legacyInboxFactory(db: Database, root: string) {
  refuseInboxFiles(root);
  if (
    instanceMailGeneration(db) !== null ||
    !db
      .query(`SELECT 1 FROM inbox_state WHERE id=1 AND version=0 AND sends_mail=0 AND draft_revision=0
        AND NOT EXISTS (SELECT 1 FROM inbox_mailboxes)
        AND NOT EXISTS (SELECT 1 FROM inbox_address_changes)
        AND NOT EXISTS (SELECT 1 FROM inbox_messages)
        AND NOT EXISTS (SELECT 1 FROM inbox_import_jobs)
        AND NOT EXISTS (SELECT 1 FROM inbox_deleted)
        AND NOT EXISTS (SELECT 1 FROM dmarc_receipts)`)
      .get()
  ) {
    throw new Error("Instance Inbox data cannot be opened by the legacy runtime");
  }
  return createProjectInbox;
}

type Permission = "inbox:get" | "inbox:send" | "inbox:manage";
type LegacyOptions = Parameters<typeof createInboxApi>[0];
export interface InboxProjectAccess {
  held(): boolean;
  revalidate(context: RequestContext, permission: Permission): void;
  sender: Pick<LegacyOptions["sender"], "compose">;
  policy: Pick<LegacyOptions["policy"], "skipReason">;
}

export type InboxRouting = Omit<RoutedInbox, "slug" | "name" | "unread"> &
  Pick<ScopedInboxReads, "unread">;

interface InstanceOptions {
  app: App;
  settings: InstanceSettingsReader;
  auth: Pick<InstanceAuth, "authorize" | "checkOrigin">;
  budgets: Pick<
    InstanceBudgets,
    "inboxParser" | "inboxDownloads" | "inboxRender" | "inboxTexts" | "attachments"
  >;
  idle: LegacyOptions["idle"];
  /** Supplied only by the offline generation verifier, never from the marker itself. */
  verifiedGeneration: string;
  project: (slug: string, id: string) => InboxProjectAccess | undefined;
  originsReleased(): boolean;
  addressesChanged(): void;
  instanceSender?: Parameters<typeof scopedDraftRoutes>[0]["instanceSender"];
}

export async function createInstanceInbox(options: InstanceOptions) {
  const { app, settings, auth, budgets, project, verifiedGeneration } = options;
  const { db, clock } = app;
  const verified = () =>
    !!verifiedGeneration.trim() && instanceMailGeneration(db) === verifiedGeneration;
  if (!verified()) {
    throw new Error("Unverified Inbox generation");
  }
  const store = new InboxStore(db, app.bootstrap.dataDir, clock);
  const owner = { kind: "owner" } as const;
  const brands = () => filterBrandsOf(settings.read()["inbox.filter.brands"]);
  const reads = new ScopedInboxReads(db, owner, brands);
  const held = () =>
    !verified() ||
    sendingHeld(db) ||
    !options.originsReleased() ||
    domainProjects(db).some(({ slug, id }) => project(slug, id)?.held() !== false);
  const prepared = !held();
  if (prepared) {
    await store.prepare();
  }
  const active = () => {
    store.checkActive();
    if (!verified() || !inboxOn(settings)) {
      throw inboxOff();
    }
  };
  const assertWritable = () => {
    active();
    if (!prepared || held()) {
      throw new HttpError(503, "Inbox is held", {}, "held");
    }
  };
  const receiveMail = createDelivery(store, undefined, budgets.inboxParser, {
    attention: (message) => app.logger.error(message),
    modes: () => filterModesOf(settings.read()["inbox.filter.rules"]),
    brands,
    volume: () => ({
      address: volumeLimit(
        settings.read()["inbox.filter.volume_address_24h"],
        defaultVolumeAddress,
      ),
      domain: volumeLimit(settings.read()["inbox.filter.volume_domain_24h"], defaultVolumeDomain),
    }),
  });
  const routing: InboxRouting = {
    mailboxLookup: () => store.mailboxLookup(),
    mailboxFor: (address) => store.mailboxFor(address),
    routingHistory: (since, digests) => store.routingHistory(since, digests),
    copyState: store.copyState.bind(store),
    unread: (limit) => reads.unread(limit),
    // A block's retroactive pass (#398) in the rule's scope: instance is the owner's view,
    // project is that project's visible messages, mailbox is the owner's view of one mailbox.
    // A project slug the registry does not know matches nothing, as it does not route yet.
    async retroactiveBlock(rule, target) {
      let scope: InboxScope = owner;
      let mailbox: string | undefined;
      if (rule.scope_kind === "project") {
        const project = domainProjects(db).find((entry) => entry.slug === rule.scope_id);
        if (!project) {
          return { moved: 0, deleted: 0, skipped: 0 };
        }
        scope = { kind: "project", id: project.id };
      } else if (rule.scope_kind === "mailbox") {
        mailbox = rule.scope_id;
      }
      const writes = new ScopedInboxWrites(store, scope, assertWritable, () => !held());
      return writes.retroactiveBlock(rule.kind, rule.value, mailbox, target);
    },
    async deliver(raw, meta) {
      assertWritable();
      return receiveMail(raw, {
        ...meta,
        beforeCommit() {
          meta.beforeCommit?.();
          assertWritable();
        },
      });
    },
  };
  const grant = (scope: InboxScope, access: () => void) => {
    const mapping = domainRevision(db);
    const revalidate = () => {
      active();
      access();
      if (domainRevision(db) !== mapping) {
        throw new HttpError(409, "Inbox assignment changed");
      }
    };
    revalidate();
    const scoped = new ScopedInboxReads(db, scope, brands);
    return { scope, reads: scoped, revision: scoped.revision(), revalidate };
  };
  function authorizeOwner(request: Request) {
    return grant(owner, () => auth.authorize(request));
  }
  function authorizeProject(
    context: RequestContext,
    slug: string,
    mount: "instance" | "project",
    permission: Permission,
  ) {
    active();
    const target = domainProjects(db).find((row) => row.slug === slug);
    const entry = target && project(slug, target.id);
    if (!target || !entry) {
      throw inboxOff();
    }
    return grant({ kind: "project", id: target.id }, () => {
      if (project(slug, target.id) !== entry) {
        throw inboxOff();
      }
      if (mount === "instance") {
        auth.authorize(context.request);
      } else {
        entry.revalidate(context, permission);
      }
    });
  }
  function sendingProject(domain: string) {
    assertWritable();
    const target = resolveDomain(db, domain);
    const entry = target && project(target.slug, target.id);
    if (!target || !entry) {
      throw new HttpError(403, "No sending policy for this identity");
    }
    const revision = domainRevision(db);
    return {
      id: target.id,
      sender: entry.sender,
      policy: entry.policy,
      revalidate() {
        assertWritable();
        if (
          domainRevision(db) !== revision ||
          project(target.slug, target.id) !== entry ||
          resolveDomain(db, domain)?.id !== target.id
        ) {
          throw new HttpError(409, "Inbox sender changed");
        }
      },
    };
  }
  const renderer = createRenderer({ clock, slots: budgets.inboxRender });
  const importer = createInstanceImport({
    app,
    store,
    settings,
    downloads: budgets.inboxDownloads,
    deliver: routing.deliver,
    assertWritable,
  });
  const ownerRoutes = [
    ...scopedMailboxRoutes({
      db,
      store,
      renderer,
      assertWritable,
      addressesChanged: () => options.addressesChanged(),
    }),
    // Listing and forgetting spam samples is owner-only in shared mode (#403 review), like
    // sender-blocks; delivery matching stays instance-wide.
    ...ownerSpamSampleRoutes({ store, assertWritable, canChange: () => !held() }),
    ...ownerFilterHitRoutes(db),
  ];
  const drafts: Parameters<typeof scopedDraftRoutes>[0] = {
    db,
    store,
    renderer,
    attachments: budgets.attachments,
    assertWritable,
    held,
    sendingProject,
  };
  if (options.instanceSender) {
    drafts.instanceSender = options.instanceSender;
  }
  const routes = [
    ...scopedImportRoutes(importer),
    ...scopedReadRoutes({ db, store, renderer, attachments: budgets.attachments }),
    ...scopedWriteRoutes({
      store,
      assertWritable,
      canChange: () => !held(),
      brands: () => filterBrandsOf(settings.read()["inbox.filter.brands"]),
    }),
    ...scopedDraftRoutes(drafts),
  ];
  const writes = new ScopedInboxWrites(store, owner, assertWritable, () => !held());
  const purge = createLoop<Array<string>>({
    db,
    clock,
    logger: app.logger,
    intervalMs: PURGE_INTERVAL_MS,
    leaseMs: 1,
    pauseMs: 250,
    batchSize: 25,
    claim: (now, _, limit) =>
      prepared && inboxOn(settings) && !held() ? writes.claimExpired(now, limit) : [],
    process: (files) => store.files.discard(files),
  });
  const answer = async (
    context: RequestContext,
    route: (typeof routes)[number] | (typeof ownerRoutes)[number],
    slug?: string,
    mount: "instance" | "project" = "instance",
  ) => {
    const access =
      slug === undefined
        ? authorizeOwner(context.request)
        : authorizeProject(context, slug, mount, route.permission);
    if (route.method !== "GET") {
      assertWritable();
      if (context.url.searchParams.get("revision") !== access.revision) {
        throw new HttpError(409, "Reload the Inbox");
      }
    }
    return answerInbox(
      context,
      { texts: budgets.inboxTexts, idle: options.idle },
      mount === "instance",
      access.revalidate,
      (call) => route.handler({ ...call, ...access }),
    );
  };
  let started = false;
  return {
    store,
    routing,
    importer,
    authorizeOwner,
    authorizeProject,
    sendingProject,
    assertWritable,
    held,
    mountInstance(
      router: Router,
      counted: (slug: string, work: () => Promise<Response>) => Promise<Response>,
    ) {
      mountInboxAgent(router, {
        auth,
        tokens: new AgentTokens(db, clock),
        routes,
        store,
        renderer,
        attachments: budgets.attachments,
        grant: (check) => grant(owner, check),
        active,
        limits: { texts: budgets.inboxTexts, idle: options.idle },
      });
      for (const route of ownerRoutes) {
        router.route(route.method, "/api/instance/inbox" + route.path, (context) =>
          answer(context, route),
        );
      }
      for (const route of routes) {
        router.route(route.method, "/api/instance/inbox" + route.path, (context) =>
          answer(context, route),
        );
        router.route(route.method, "/api/instance/inbox/projects/:slug" + route.path, (context) => {
          const slug = context.params.slug;
          if (!slug) {
            throw inboxOff();
          }
          return counted(slug, () => answer(context, route, slug));
        });
      }
    },
    mountProject(router: Router, slug: string, projectAuth: Pick<Authentication, "middleware">) {
      for (const route of routes) {
        router.route(
          route.method,
          "/api/inbox" + route.path,
          (context) => answer(context, route, slug, "project"),
          projectAuth.middleware(route.permission),
        );
      }
    },
    start(fail: (error: unknown) => void) {
      store.checkActive();
      if (started) {
        return;
      }
      if (prepared && !held()) {
        store.recover();
      }
      void purge.done.catch(() => fail(new Error("Inbox purge failed")));
      purge.start();
      started = true;
    },
    async stop() {
      store.stop();
      await Promise.all([purge.stop(), importer.stop()]);
    },
  };
}
export type InstanceInbox = Awaited<ReturnType<typeof createInstanceInbox>>;
