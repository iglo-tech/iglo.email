// Adapted from listmonk internal/core/campaigns.go, models/campaigns.go and
// queries/campaigns.sql at 6fcd95f.
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { prepareNamedQueries } from "@/db/queries";
import { writeTransaction } from "@/db/transaction";
import { must } from "@/invariant";
import { lowercaseGlob } from "@/campaigns/search";
import sql from "@/campaigns/store.sql" with { type: "text" };

export type CampaignStatus =
  | "draft"
  | "scheduled"
  | "running"
  | "paused"
  | "cancelled"
  | "finished";
export type ContentType = "richtext" | "html" | "markdown" | "plain" | "visual";
export const contentTypes: ReadonlyArray<ContentType> = [
  "richtext",
  "html",
  "markdown",
  "plain",
  "visual",
];
export interface CampaignRow {
  id: bigint;
  uuid: string;
  name: string;
  subject: string;
  from_email: string;
  body: string;
  body_source: string | null;
  altbody: string | null;
  content_type: ContentType;
  send_at: string | null;
  headers: string;
  attribs: string;
  status: CampaignStatus;
  tags: string | null;
  type: "regular" | "optin";
  messenger: string;
  template_id: bigint | null;
  to_send: bigint;
  sent: bigint;
  failed: bigint;
  unknown: bigint;
  max_subscriber_id: bigint;
  last_subscriber_id: bigint;
  archive: bigint;
  archive_slug: string | null;
  archive_template_id: bigint | null;
  archive_meta: string;
  started_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  views: bigint;
  clicks: bigint;
  bounces: bigint;
  lists: string;
  media: string;
}
/** One page of campaigns, and how many match the filter in all. */
export interface CampaignPage {
  rows: Array<CampaignRow>;
  total: number;
}
/** The writable campaign fields after request binding and validation. */
export interface WritableCampaign {
  type: "regular" | "optin";
  name: string;
  subject: string;
  from_email: string;
  body: string;
  body_source: string | null;
  altbody: string | null;
  content_type: ContentType;
  send_at: string | null;
  headers: Array<Record<string, string>>;
  attribs: Record<string, unknown>;
  tags: Array<string>;
  messenger: string;
  template_id: bigint | null;
  archive: boolean;
  archive_slug: string | null;
  archive_template_id: bigint | null;
  archive_meta: Record<string, unknown>;
}
export interface Scope {
  all: boolean;
  ids: Array<bigint>;
}
export interface CampaignFilter {
  query: string;
  statuses: Array<string>;
  tags: Array<string>;
  type: string;
}
export class CampaignError extends Error {
  constructor(readonly reason: "missing" | "slug" | "template" | `status:${string}`) {
    super(reason);
  }
}
const sortFields = new Set(["name", "status", "created_at", "updated_at", "started_at", "send_at"]);
const ids = (values: Array<bigint>) => JSON.stringify(values.map(String)).replaceAll('"', "");

/** listmonk normalizeTags: trim and replace whitespace runs with a dash; drop empties. */
export function normalizeTags(tags: Array<string>): Array<string> {
  return tags.flatMap((t) => {
    const slug = t.trim().replaceAll(/\s+/g, "-");
    return slug ? [slug] : [];
  });
}

/** Owner lookups for the tables a campaign references (templates, lists). */
export interface CampaignReferences {
  templateExists(id: bigint): boolean;
  defaultTemplate(): bigint | null;
  listName(id: bigint): string | null;
  mediaFilename(id: bigint): string | null;
}

const values = (c: WritableCampaign) => ({
  headers: JSON.stringify(c.headers),
  attribs: JSON.stringify(c.attribs),
  tags: c.tags.length ? JSON.stringify(c.tags) : null,
  archiveMeta: JSON.stringify(c.archive_meta),
});
export function createCampaignStore(db: Database, clock: Clock, refs: CampaignReferences) {
  const q = prepareNamedQueries(db, [{ name: "campaigns/store", sql }]);
  const get = (id: bigint) => q.get("campaign-by-id").get(id) as CampaignRow | null;
  const now = () => clock.now().toISOString();
  const slugOwner = (slug: string | null) =>
    slug === null
      ? null
      : ((q.get("archive-slug-owner").get(slug) as { id: bigint } | null)?.id ?? null);
  const templateExists = (id: bigint | null) => id === null || refs.templateExists(id);
  const setLists = (id: bigint, listIds: Array<bigint>) => {
    q.get("delete-other-campaign-lists").run(id, ids(listIds));
    for (const list of listIds) {
      const name = refs.listName(list);
      if (name !== null) {
        q.get("insert-campaign-list").run(id, list, name);
      }
    }
  };
  const setMedia = (id: bigint, mediaIds: Array<bigint>) => {
    q.get("delete-other-campaign-media").run(id, ids(mediaIds));
    // Upstream's ID filter: an ID that names no media is left out.
    for (const media of mediaIds) {
      const filename = refs.mediaFilename(media);
      if (filename !== null) {
        q.get("insert-campaign-media").run(id, media, filename);
      }
    }
  };
  return {
    get,
    byUuid: (uuid: string) =>
      q.get("campaign-by-uuid").get(uuid) as {
        id: bigint;
        uuid: string;
        type: string;
        status: string;
      } | null,
    archived(limit: number, offset: number) {
      const rows = q.get("archived-campaigns").all(limit, offset) as Array<{
        id: bigint;
        total: bigint;
      }>;
      return { ids: rows.map((row) => row.id), total: Number(rows[0]?.total ?? 0) };
    },
    archivedId: (key: string) =>
      (q.get("archived-campaign-id").get(key) as { id: bigint } | null)?.id ?? null,
    subscriberViews: (subscriberId: bigint) =>
      (
        q.get("subscriber-campaign-views").all(subscriberId) as Array<{
          campaign: string;
          views: bigint;
        }>
      ).map((row) => ({ campaign: row.campaign, views: Number(row.views) })),
    listIds: (id: bigint) =>
      (q.get("campaign-list-ids").all(id) as Array<{ list_id: bigint }>).map((r) => r.list_id),
    /** D126 (r2): whether the runner has delivered this campaign to anyone. */
    hasDeliveries: (id: bigint) =>
      (q.get("campaign-has-deliveries").get(id) as { has: bigint }).has === 1n,
    /** D126: whether the runner delivered this campaign to the subscriber (their links pair). */
    delivered: (id: bigint, subscriberId: bigint) =>
      (q.get("campaign-delivered").get(id, subscriberId) as { has: bigint }).has === 1n,
    /** GetRunningCampaignStats. */
    running() {
      return q.get("running-campaigns").all() as Array<{
        id: bigint;
        status: CampaignStatus;
        to_send: bigint;
        sent: bigint;
        failed: bigint;
        unknown: bigint;
        started_at: string | null;
        updated_at: string | null;
      }>;
    },
    hasLists(id: bigint, listIds: Array<bigint>): boolean {
      return (q.get("campaign-has-lists").get(id, ids(listIds)) as { has: bigint }).has === 1n;
    },
    query(
      filter: CampaignFilter,
      scope: Scope,
      orderBy: string,
      order: string,
      offset: number,
      limit: number,
    ): CampaignPage {
      const field = sortFields.has(orderBy) ? orderBy : "created_at";
      // B80: order takes any case; anything but asc sorts descending, as before.
      const direction = order.toLowerCase() === "asc" ? "ASC" : "DESC";
      const found = q
        .get("query-campaign-ids")
        .all(
          JSON.stringify(filter.statuses),
          JSON.stringify(filter.tags),
          lowercaseGlob(filter.query),
          filter.type,
          scope.all ? 1 : 0,
          ids(scope.ids),
          field,
          direction,
          limit < 1 ? -1 : limit,
          offset,
        ) as Array<{ id: bigint; total: bigint }>;
      return {
        rows: found.map((r) => get(r.id)).filter((r): r is CampaignRow => r !== null),
        total: Number(found[0]?.total ?? 0),
      };
    },
    /** create-campaign: the given or default template; the campaign is always a draft. */
    create(input: WritableCampaign, listIds: Array<bigint>, mediaIds: Array<bigint>): CampaignRow {
      return writeTransaction(db, () => {
        if (slugOwner(input.archive_slug) !== null) {
          throw new CampaignError("slug");
        }
        let template: bigint | null = null;
        if (input.template_id !== null) {
          if (templateExists(input.template_id)) {
            template = input.template_id;
          }
        } else if (input.content_type !== "visual") {
          template = refs.defaultTemplate();
        }
        const archiveTemplate =
          input.archive_template_id !== null && templateExists(input.archive_template_id)
            ? input.archive_template_id
            : null;
        const v = values(input);
        const at = now();
        const { id } = q
          .get("insert-campaign")
          .get(
            crypto.randomUUID(),
            input.type,
            input.name,
            input.subject,
            input.from_email,
            input.body,
            input.altbody,
            input.content_type,
            input.send_at,
            v.headers,
            v.attribs,
            v.tags,
            input.messenger,
            template,
            input.archive ? 1 : 0,
            input.archive_slug,
            archiveTemplate,
            v.archiveMeta,
            input.body_source,
            at,
            at,
          ) as { id: bigint };
        setLists(id, listIds);
        setMedia(id, mediaIds);
        return must(get(id), "campaign row");
      });
    },
    /** update-campaign within one write: the caller's merge is rechecked against the row. */
    update(
      id: bigint,
      merge: (row: CampaignRow) => {
        value: WritableCampaign;
        listIds: Array<bigint>;
        mediaIds: Array<bigint>;
      },
    ): CampaignRow {
      return writeTransaction(db, () => {
        const row = get(id);
        if (!row) {
          throw new CampaignError("missing");
        }
        const { value, listIds, mediaIds } = merge(row);
        const owner = slugOwner(value.archive_slug);
        if (owner !== null && owner !== id) {
          throw new CampaignError("slug");
        }
        if (!templateExists(value.template_id) || !templateExists(value.archive_template_id)) {
          throw new CampaignError("template");
        }
        const v = values(value);
        q.get("update-campaign").run(
          id,
          value.name,
          value.subject,
          value.from_email,
          value.body,
          value.altbody === "" ? null : value.altbody,
          value.content_type,
          value.send_at,
          v.headers,
          v.attribs,
          v.tags,
          value.messenger,
          value.template_id,
          value.archive ? 1 : 0,
          value.archive_slug,
          value.archive_template_id,
          v.archiveMeta,
          value.body_source,
          now(),
        );
        setLists(id, listIds);
        setMedia(id, mediaIds);
        return must(get(id), "campaign row");
      });
    },
    /** UpdateCampaignStatus: upstream's transitions, checked and written in one transaction. */
    updateStatus(id: bigint, status: string): CampaignRow {
      return writeTransaction(db, () => {
        const row = get(id);
        if (!row) {
          throw new CampaignError("missing");
        }
        const from = row.status;
        let refused = "";
        switch (status) {
          case "draft":
            if (from !== "scheduled") {
              refused = "onlyScheduledAsDraft";
            }
            break;
          case "scheduled":
            if (from !== "draft" && from !== "paused") {
              refused = "onlyDraftAsScheduled";
            }
            if (row.send_at === null) {
              refused = "needsSendAt";
            }
            break;
          case "running":
            if (from !== "paused" && from !== "draft") {
              refused = "onlyPausedDraft";
            }
            break;
          case "paused":
            if (from !== "running") {
              refused = "onlyActivePause";
            }
            break;
          case "cancelled":
            if (from !== "running" && from !== "paused") {
              refused = "onlyActiveCancel";
            }
            break;
          case "finished":
            break;
          default:
            refused = "invalid";
        }
        if (refused) {
          throw new CampaignError(`status:${refused}`);
        }
        q.get("update-campaign-status").run(id, status, now());
        // listmonk returns the campaign read before the write with the requested status.
        return { ...row, status: status as CampaignStatus };
      });
    },
    updateArchive(
      id: bigint,
      archive: boolean,
      templateId: bigint,
      meta: Record<string, unknown> | null,
      slug: string,
    ): void {
      writeTransaction(db, () => {
        if (!get(id)) {
          return;
        }
        const owner = slugOwner(slug || null);
        if (owner !== null && owner !== id) {
          throw new CampaignError("slug");
        }
        if (templateId > 0n && !templateExists(templateId)) {
          throw new CampaignError("template");
        }
        q.get("update-campaign-archive").run(
          id,
          archive ? 1 : 0,
          slug || null,
          templateId,
          meta === null ? null : JSON.stringify(meta),
          now(),
        );
      });
    },
    remove(id: bigint): boolean {
      return q.get("delete-campaign").run(id).changes > 0;
    },
    removeMany(selection: Array<bigint>, filter: CampaignFilter, scope: Scope): void {
      writeTransaction(db, () => {
        const found = q
          .get("delete-campaign-ids")
          .all(
            ids(selection),
            lowercaseGlob(filter.query),
            JSON.stringify(filter.statuses),
            JSON.stringify(filter.tags),
            filter.type,
            scope.all ? 1 : 0,
            ids(scope.ids),
          ) as Array<{ id: bigint }>;
        for (const row of found) {
          q.get("delete-campaign").run(row.id);
        }
      });
    },
    /** One page of a campaign's skipped deliveries (B116, D131): subscriber, reason and time. */
    skippedDeliveries(id: bigint, page: number, perPage: number) {
      const rows = q.get("skipped-deliveries").all(id, perPage, (page - 1) * perPage) as Array<{
        subscriber_id: bigint;
        reason: string | null;
        at: string;
      }>;
      const total = (q.get("skipped-deliveries-count").get(id) as { total: bigint }).total;
      return { rows, total };
    },
    /** One page of a campaign's failed or unknown deliveries (B193c): subscriber, reason and time. */
    outcomeDeliveries(id: bigint, status: "failed" | "unknown", page: number, perPage: number) {
      const rows = q
        .get(status === "failed" ? "failed-deliveries" : "unknown-deliveries")
        .all(id, perPage, (page - 1) * perPage) as Array<{
        subscriber_id: bigint;
        reason: string | null;
        at: string;
      }>;
      const total = (
        q
          .get(status === "failed" ? "failed-deliveries-count" : "unknown-deliveries-count")
          .get(id) as { total: bigint }
      ).total;
      return { rows, total };
    },
    registerView(id: bigint, subscriberId: bigint | null) {
      q.get("register-campaign-view").run(id, subscriberId, now());
    },
    /** Records that this campaign's rendered content produced the link. */
    registerLink(id: bigint, linkId: bigint) {
      q.get("register-campaign-link").run(id, linkId);
    },
    hasLink(id: bigint, linkId: bigint): boolean {
      return (q.get("campaign-has-link").get(id, linkId) as { has: bigint }).has === 1n;
    },
    registerClick(id: bigint, linkId: bigint, subscriberId: bigint | null) {
      q.get("register-campaign-click").run(id, linkId, subscriberId, now());
    },
    close: () => q.close(),
  };
}
export type CampaignStore = ReturnType<typeof createCampaignStore>;
