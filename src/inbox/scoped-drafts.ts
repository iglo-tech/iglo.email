import type { Database } from "bun:sqlite";
import {
  attachmentId,
  draftFields,
  draftOrigin,
  revisionOf,
  seenDraft,
  uploadedFile,
  uploadRules,
} from "@/inbox/api";
import type { BodyRules } from "@/inbox/body";
import { localAddress } from "@/inbox/native-sender";
import { normalize } from "@/inbox/mime";
import type { Renderer } from "@/inbox/renderer";
import type { InboxScope } from "@/inbox/scope";
import { visibleMessage } from "@/inbox/scope";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import { createInboxSend } from "@/inbox/send";
import type { DraftGuard, InboxStore } from "@/inbox/store";
import type { Draft, DraftFields } from "@/inbox/types";
import type { Sender } from "@/messaging/dispatcher";
import { resolveDomain } from "@/projects/domains";
import type { RequestContext } from "@/server/context";
import { HttpError, ok } from "@/server/response";
import { refuseWhileHeld } from "@/settings/hold";
import type { ByteGate } from "@/tx/gate";
import type { AddressPolicy } from "@/validation/policy";

interface Call extends Pick<RequestContext, "request" | "params"> {
  query: URLSearchParams;
  scope: InboxScope;
  revision: string;
  reads: ScopedInboxReads;
  revalidate(): void;
  json(): Promise<ReadonlyMap<string, unknown>>;
  body(rules: BodyRules): Promise<Uint8Array<ArrayBuffer>>;
}

interface Transport {
  sender: Pick<Sender, "compose">;
  policy: Pick<AddressPolicy, "skipReason">;
  revalidate(): void;
}

interface Options {
  db: Database;
  store: InboxStore;
  renderer: Renderer;
  attachments: ByteGate;
  assertWritable(): void;
  held?: () => boolean;
  sendingProject(domain: string): Transport & { id: string };
  /** Exact identity opted into instance validation, suppression and the shared dispatcher. */
  instanceSender?(address: string): (Transport & { address: string }) | undefined;
}

function request(options: Options, call: Call) {
  const { db, store } = options;
  const { scope, reads } = call;
  let expected = call.revision;
  const auth = () => {
    call.revalidate();
    options.assertWritable();
    refuseWhileHeld(db);
    store.checkActive();
  };
  const guard: DraftGuard = {
    check() {
      auth();
      if (expected !== reads.revision()) {
        throw new HttpError(409, "Reload the inbox");
      }
    },
    changed() {
      expected = reads.revision();
    },
  };
  function visible(uuid: string) {
    if (!visibleMessage(db, scope, uuid)) {
      throw new HttpError(404);
    }
  }
  function identity({ from, mailbox }: DraftFields) {
    const address = normalize(from);
    if (!address && scope.kind === "owner") {
      return;
    }
    const local = localAddress(address);
    if (
      !local ||
      (scope.kind === "project" && resolveDomain(db, local.domain)?.id !== scope.id) ||
      !db
        .query(
          "SELECT 1 FROM inbox_addresses a JOIN inbox_mailboxes b ON a.mailbox_id=b.id WHERE b.uuid=? AND a.address=?",
        )
        .get(mailbox, address)
    ) {
      throw new HttpError(404);
    }
    return local;
  }
  function composition(fields: ReadonlyMap<string, unknown>) {
    for (const key of [
      "project",
      "project_id",
      "domain",
      "evidence",
      "matches",
      "delivered_to",
      "source_message_id",
      "source_kind",
    ]) {
      if (fields.has(key)) {
        throw new HttpError(400, "Inbox attribution is determined by the server");
      }
    }
    return draftFields(fields, options.renderer);
  }
  function draftResult(draft: Draft) {
    guard.check();
    visible(draft.uuid);
    return ok({
      ...draft,
      reply_to_message:
        draft.reply_to_message && visibleMessage(db, scope, draft.reply_to_message)
          ? draft.reply_to_message
          : null,
      forward_message:
        draft.forward_message && visibleMessage(db, scope, draft.forward_message)
          ? draft.forward_message
          : null,
    });
  }
  function fileGuard(uuid: string, id: string): DraftGuard {
    const check = () => {
      guard.check();
      visible(uuid);
      const revisions = call.query.getAll("draft_revision");
      const current = db
        .query<{ revision: bigint }, [string]>(
          "SELECT revision FROM inbox_messages WHERE uuid=? AND status='draft'",
        )
        .get(uuid);
      if (!current) {
        throw new HttpError(404);
      }
      if (revisions.length !== 1 || revisions[0] !== String(current.revision)) {
        throw new HttpError(409, "Reload the draft");
      }

      const other = db
        .query(
          "SELECT 1 FROM inbox_attachments a JOIN inbox_messages m ON a.message_id=m.id WHERE a.uuid=? AND m.uuid<>?",
        )
        .get(id, uuid);
      if (other) {
        throw new HttpError(404);
      }
    };
    check();
    return { check, changed: () => guard.changed() };
  }
  async function send(uuid: string) {
    const message = reads.message(uuid);
    if (!message || message.direction !== "outbound") {
      throw new HttpError(404);
    }
    if (message.status !== "draft") {
      return ok(message);
    }
    const seen = seenDraft(await call.json());
    guard.check();
    visible(uuid);
    const draft = store.draft(uuid, seen);
    const from = identity(draft);
    if (!from) {
      throw new HttpError(400, "Choose a sending identity");
    }
    const mapped = resolveDomain(db, from.domain);
    const transport = () => {
      if (mapped) {
        const project = options.sendingProject(from.domain);
        if (project.id === mapped.id) {
          return project;
        }
      } else if (scope.kind === "owner") {
        const instance = options.instanceSender?.(from.address);
        if (instance?.address === from.address) {
          return instance;
        }
      }
      throw new HttpError(403, "Sending is not configured for this identity");
    };
    const selected = transport();
    const check = () => {
      guard.check();
      visible(uuid);
      identity(draft);
      if (resolveDomain(db, from.domain)?.id !== mapped?.id) {
        throw new HttpError(409);
      }
      if (!mapped) {
        const current = transport();
        if (current.sender !== selected.sender || current.policy !== selected.policy) {
          throw new HttpError(409, "The instance sender changed");
        }
      }
      selected.revalidate();
    };
    const sender = createInboxSend({
      ...options,
      ...selected,
      stillOn: check,
      guard: { check, changed: () => guard.changed() },
    });
    await sender(uuid, async () => seen);
    guard.check();
    const result = reads.message(uuid);
    if (!result) {
      throw new HttpError(404);
    }
    return ok(result);
  }
  return { guard, visible, identity, composition, draftResult, fileGuard, send };
}

export function scopedDraftRoutes(options: Options) {
  const { store } = options;
  const uploads = uploadRules(options.attachments);
  function route(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    run: (call: Call, ctx: ReturnType<typeof request>, uuid: string) => Promise<Response>,
  ) {
    return {
      method,
      path,
      permission: "inbox:send" as const,
      async handler(call: Call) {
        if (
          call.query.getAll("revision").length !== 1 ||
          call.query.get("revision") !== call.revision
        ) {
          throw new HttpError(409, "Reload the inbox");
        }
        const ctx = request(options, call);
        ctx.guard.check();
        const uuid = call.params.uuid ?? "";
        if (path !== "/drafts") {
          ctx.visible(uuid);
        }
        const response = await run(call, ctx, uuid);
        ctx.guard.check();
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Inbox-Revision", call.reads.revision());
        return response;
      },
    };
  }
  return [
    route("POST", "/drafts", async (call, ctx) => {
      const fields = await call.json();
      ctx.guard.check();
      const origin = draftOrigin(fields);
      if (
        origin.uuid &&
        options.db.query("SELECT 1 FROM inbox_messages WHERE uuid=?").get(origin.uuid)
      ) {
        ctx.visible(origin.uuid);
      }
      const parent = origin.reply_to_message ?? origin.forward_message;
      if (parent) {
        ctx.visible(parent);
      }
      const source = store.draftSource(origin);
      const checkSource = () => {
        ctx.guard.check();
        if (parent) {
          ctx.visible(parent);
        }
        if (source?.status === "draft" && store.draftSource(origin)?.revision !== source.revision) {
          throw new HttpError(409, "The source draft changed");
        }
      };
      const draft = { ...(await ctx.composition(fields)), ...origin };
      checkSource();
      ctx.identity(draft);
      return ctx.draftResult(
        await store.createDraft(draft, source, {
          check: checkSource,
          changed: () => ctx.guard.changed(),
        }),
      );
    }),
    route("PUT", "/drafts/:uuid", async (call, ctx, uuid) => {
      const fields = await call.json();
      const draft = await ctx.composition(fields);
      ctx.guard.check();
      ctx.visible(uuid);
      ctx.identity(draft);
      return ctx.draftResult(
        store.updateDraft(uuid, { ...draft, revision: revisionOf(fields) }, ctx.guard),
      );
    }),
    route("DELETE", "/drafts/:uuid", async (call, ctx, uuid) => {
      const seen = seenDraft(await call.json());
      ctx.guard.check();
      ctx.visible(uuid);
      await store.deleteDraft(uuid, seen, ctx.guard);
      return new Response(null, { status: 204 });
    }),
    route("POST", "/messages/:uuid/resend", async (_call, ctx, uuid) => {
      return ctx.draftResult(await store.resend(uuid, ctx.guard));
    }),
    route("PUT", "/drafts/:uuid/attachments/:attachment", async (call, ctx, uuid) => {
      const id = attachmentId(call);
      const guard = ctx.fileGuard(uuid, id);
      const place = store.uploadPlace(uuid, id);
      if (place.held) {
        return ok(place.held);
      }
      const type = call.request.headers.get("content-type") ?? "";
      if (type.split(";", 1)[0]?.trim().toLowerCase() !== "multipart/form-data") {
        throw new HttpError(415);
      }
      const file = await uploadedFile(await call.body(uploads), type);
      const bytes = await file.bytes();
      guard.check();
      const result = await store.addAttachment(
        place,
        file.name.slice(0, 512) || "attachment",
        file.type.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream",
        bytes,
        guard,
      );
      ctx.guard.check();
      ctx.visible(uuid);
      return ok(result);
    }),
    route("DELETE", "/drafts/:uuid/attachments/:attachment", async (call, ctx, uuid) => {
      const id = attachmentId(call);
      await store.deleteAttachment(uuid, id, ctx.fileGuard(uuid, id));
      return new Response(null, { status: 204 });
    }),
    route("POST", "/drafts/:uuid/send", (_call, ctx, uuid) => ctx.send(uuid)),
  ];
}
