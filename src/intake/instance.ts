import type { App } from "@/app";
import { writeTransaction } from "@/db/transaction";
import type { SnsClient } from "@/bounces/ses";
import { download } from "@/inbox/api";
import type { ParserSlot } from "@/inbox/deliver";
import { embeddedParts } from "@/inbox/mime";
import { parseInChild } from "@/inbox/parser";
import { busy, createRenderer, messageLinks, RENDER_WAIT_MS } from "@/inbox/renderer";
import { filterBrandsOf } from "@/inbox/brands";
import { senderReport } from "@/inbox/sender";
import { remote } from "@/inbox/store";
import type { UnroutedPreview } from "@/inbox/types";
import type { IntakeRouting } from "@/intake/loop";
import type { Middleware } from "@/server/context";
import { Router } from "@/server/router";
import { HttpError, ok } from "@/server/response";
import { inboxOn } from "@/inbox/switch";
import { sendingHeld } from "@/settings/hold";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { InstanceAuth } from "@/users/instance-auth";
import { blockInput } from "@/intake/blocks";
import { intakeLoops } from "@/intake/loop";
import { checkConnection, ListingSlot, storage } from "@/intake/s3";
import { UnsafeObjectError } from "@/intake/adapter";
import { createRefusalLog, notification, objectId, sweepHeaders } from "@/intake/ses";
import { intakeStore, storedVerdicts } from "@/intake/store";
import { createByteGate } from "@/tx/gate";
import type { ByteGate } from "@/tx/gate";
import { readBody } from "@/users/input";
import type { SenderBlockRetroactiveResult } from "@/inbox/types";

const blockId = (value: string) => {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, "Invalid sender block ID.");
  }
  return Number(value);
};

/** Originals of undelivered mail read from S3 at once. */
const ORIGINALS = 2;

const messageId = (value: string) => {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, "Invalid message ID.");
  }
  return Number(value);
};

export function createIntake(
  options: IntakeRouting & {
    app: App;
    auth: InstanceAuth;
    settings: InstanceSettingsReader;
    sns: SnsClient;
    endpoint: string | undefined;
    parser: ParserSlot;
    renderSlots: ByteGate;
    attention: (line: string) => void;
    limit: Middleware;
  },
) {
  const { app, auth, settings, sns, endpoint, parser, attention, limit } = options;
  const store = intakeStore(app, attention);
  let refused = createRefusalLog(app.clock, attention);
  const router = new Router();
  const stop = new AbortController();
  const enabled = () => inboxOn(settings);
  const stopped = () => stop.signal.aborted || sendingHeld(app.db);
  const held = () => stopped() || (options.mailboxStore === "instance" && options.held());
  const active = () => enabled() && !stopped();
  const current = () => {
    if (!enabled()) {
      throw new HttpError(404);
    }
    if (held()) {
      throw new HttpError(
        503,
        "Receiving mail is on hold. Release the instance restore hold before trying again.",
      );
    }
    return settings.read();
  };
  const brands = () => filterBrandsOf(settings.read()["inbox.filter.brands"]);
  const slot = new ListingSlot();
  const client = () => storage(slot, settings.read(), endpoint, app.clock, stop.signal);
  const loops = intakeLoops({
    ...options,
    store,
    settings: () => settings.read(),
    storage: client,
    parser,
    active,
    attention,
  });
  const renderer = createRenderer({ clock: app.clock, slots: options.renderSlots });
  /** The original of a waiting row from the bucket and prefix now saved, or why it cannot be read. */
  async function readOriginal(id: bigint) {
    const config = current();
    const row = store.original(id);
    if (!row) {
      throw new HttpError(404);
    }
    if (
      row.bucket !== String(config["inbox.s3_bucket"]) ||
      objectId(row.object_key, String(config["inbox.s3_prefix"])) !== row.ses_id
    ) {
      throw new HttpError(
        409,
        "This message's original is not in the S3 bucket and prefix now saved. Check the inbox settings.",
      );
    }
    const raw = await Promise.try(() => client().read(row.object_key)).catch((error: unknown) => {
      throw new HttpError(
        error instanceof UnsafeObjectError ? 409 : 502,
        error instanceof Error ? error.message : "Could not reach S3. Check the connection.",
      );
    });
    current();
    if (!raw) {
      throw new HttpError(409, "The original message is no longer in Amazon S3.");
    }
    if (!store.original(id)) {
      throw new HttpError(409, "This message is no longer waiting.");
    }
    // A swept original has its verdicts in the headers SES put first, as intake reads them.
    const verdicts = row.source === "sweep" ? sweepHeaders(raw).verdicts : storedVerdicts(row);
    return { raw, verdicts };
  }
  // Apart from the renderer's places: a slow S3 or a busy parser never keeps delivered mail from
  // opening. Few, because each can hold an original of 40 MiB and its parsed copy.
  const originals = createByteGate({
    clock: app.clock,
    maxBytes: ORIGINALS,
    maxHolders: ORIGINALS,
    waitMs: RENDER_WAIT_MS,
    maxWaiters: 20,
  });
  async function withOriginal<T>(work: () => Promise<T>) {
    const place = await originals.acquire(1);
    if (!place) {
      throw busy();
    }
    return work().finally(() => place.release());
  }
  async function previewMail(id: bigint) {
    const { raw, verdicts } = await readOriginal(id);
    const mail = await parser.run(false, () => parseInChild(raw, app.clock));
    return { mail, verdicts, embedded: embeddedParts(mail, verdicts.virus === "FAIL") };
  }
  router.route(
    "POST",
    "/webhooks/service/ses/inbound",
    async ({ request }) => {
      const notice = await notification(request, sns, current, refused);
      if (notice) {
        try {
          writeTransaction(app.db, () => store.insert(notice, "sns"));
        } catch {
          attention("Could not save an SES inbound notice.");
          throw new HttpError(500);
        }
        loops.wake();
      }
      return ok(true);
    },
    (_c, next) => {
      current();
      return next();
    },
    limit,
  );
  const path = "/api/instance/inbox/unrouted";
  router.route("GET", path, ({ request, url }) => {
    auth.authorize(request);
    const before = url.searchParams.get("before");
    return ok(
      store.list(before === null ? 0 : messageId(before), loops.outstandingReview, brands()),
    );
  });
  router.route("POST", path + "/:id", async ({ request, params }) => {
    auth.authorize(request);
    current();
    return ok({ delivered: await loops.retry(BigInt(messageId(params.id ?? ""))) });
  });
  router.route("DELETE", path + "/:id", ({ request, params }) => {
    auth.authorize(request);
    current();
    if (!loops.discard(BigInt(messageId(params.id ?? "")))) {
      throw new HttpError(409, "The message is no longer waiting or is being processed.");
    }
    return new Response(null, { status: 204 });
  });
  router.route("GET", path + "/:id", async ({ request, params }) => {
    auth.authorize(request);
    const id = BigInt(messageId(params.id ?? ""));
    const { mail, verdicts, embedded } = await withOriginal(() => previewMail(id));
    const response = ok({
      sender: senderReport(
        { from: mail.from, reply_to: mail.replyTo },
        { ...verdicts, several_senders: mail.severalSenders },
        brands(),
      ),
      has_virus: verdicts.virus === "FAIL",
      has_remote_images: remote(mail.html),
      attachments: mail.attachments
        .filter((part) => !embedded.has(part))
        .map((part) => ({
          filename: part.filename,
          content_type: part.content_type,
          size: part.bytes.length,
        })),
    } satisfies UnroutedPreview);
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
  router.route("GET", path + "/:id/document", async ({ request, params, url }) => {
    auth.authorize(request);
    const id = BigInt(messageId(params.id ?? ""));
    return withOriginal(async () => {
      const { mail, embedded } = await previewMail(id);
      return renderer.document(
        async () => ({
          html: mail.html,
          text: mail.text,
          inline: new Map(
            [...embedded].map((part) => [
              part.content_id,
              `data:${part.content_type};base64,${part.bytes.toBase64()}`,
            ]),
          ),
        }),
        () => mail.text,
        url.searchParams.get("images") === "1",
      );
    });
  });
  router.route("GET", path + "/:id/links", async ({ request, params }) => {
    auth.authorize(request);
    const id = BigInt(messageId(params.id ?? ""));
    const links = await withOriginal(async () => {
      const { html, text } = (await previewMail(id)).mail;
      return renderer.links(() => ({ html, text }));
    });
    const response = ok(messageLinks(links));
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
  router.route("GET", path + "/:id/raw", async ({ request, params }) => {
    auth.authorize(request);
    const id = BigInt(messageId(params.id ?? ""));
    const { raw, verdicts } = await withOriginal(() => readOriginal(id));
    if (verdicts.virus === "FAIL") {
      throw new HttpError(403);
    }
    const response = download(new Blob([raw]).stream(), {
      filename: "message.eml",
      content_type: "message/rfc822",
      size: raw.length,
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
  // Sender blocks (#399): instance session only, like unrouted and waiting. No project mount
  // serves them, so a project never sees or removes another scope's blocks.
  const senderBlocks = "/api/instance/inbox/sender-blocks";
  router.route("GET", senderBlocks, ({ request, url }) => {
    auth.authorize(request);
    const before = url.searchParams.get("before");
    return ok(store.blocks.list(before === null ? 0 : messageId(before)));
  });
  router.route("POST", senderBlocks, async ({ request }) => {
    auth.authorize(request);
    current();
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json") {
      throw new HttpError(415);
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(request));
    } catch {
      throw new HttpError(400, "Invalid sender block");
    }
    const input = blockInput(body);
    const block = store.blocks.create(input);
    // Retroaction (#398) runs after the rule is stored, so later mail is already refused while
    // existing conversations move in batches — each through its store's own patch/delete path,
    // in the rule's scope. A failure part-way leaves the batches already done moved; posting
    // the same rule again runs the pass over what is left. No target leaves history untouched.
    let retroactive: SenderBlockRetroactiveResult | null = null;
    if (input.retroactive) {
      let moved = 0;
      let deleted = 0;
      let skipped = 0;
      const add = (result: SenderBlockRetroactiveResult) => {
        moved += result.moved;
        deleted += result.deleted;
        skipped += result.skipped;
      };
      if (options.mailboxStore === "instance") {
        add(await options.routing.retroactiveBlock(input, input.retroactive));
      } else {
        for (const project of options.projects()) {
          add(await project.retroactiveBlock(input, input.retroactive));
        }
      }
      retroactive = { moved, deleted, skipped };
      current();
    }
    return ok({ ...block, retroactive_result: retroactive }, 201);
  });
  router.route("DELETE", senderBlocks + "/:id", ({ request, params }) => {
    auth.authorize(request);
    current();
    if (!store.blocks.remove(blockId(params.id ?? ""))) {
      throw new HttpError(409, "This sender block is no longer there.");
    }
    return new Response(null, { status: 204 });
  });
  const kept = "/api/instance/inbox/kept";
  router.route("GET", kept + "/progress", ({ request }) => {
    auth.authorize(request);
    return ok({ ...store.repairProgress(), held: held() });
  });
  router.route("GET", kept, ({ request, url }) => {
    auth.authorize(request);
    const before = url.searchParams.get("before");
    return ok(store.kept(before === null ? 0 : messageId(before)));
  });
  for (const path of [kept + "/reingest", kept + "/:id/reingest"]) {
    router.route("POST", path, ({ request, params }) => {
      auth.authorize(request);
      current();
      const result = store.queueRepair(
        params.id === undefined ? undefined : BigInt(messageId(params.id)),
      );
      if (!result.queued && !result.already_queued && params.id) {
        throw new HttpError(409, "This original is no longer kept or is busy.");
      }
      loops.wake();
      return ok({ ...result, note: "Permanently deleted copies are not restored." }, 202);
    });
  }
  const waiting = "/api/instance/inbox/waiting";
  router.route("GET", waiting, ({ request, url }) => {
    auth.authorize(request);
    const before = url.searchParams.get("before");
    return ok(store.waiting(before === null ? 0 : messageId(before), loops.outstandingReview));
  });
  router.route("DELETE", waiting + "/:id", ({ request, params }) => {
    auth.authorize(request);
    current();
    if (!store.dismiss(BigInt(messageId(params.id ?? "")))) {
      throw new HttpError(409, "The message is no longer waiting or is being processed.");
    }
    loops.wake();
    return new Response(null, { status: 204 });
  });
  const check = "/api/instance/inbox/check";
  let checking: { cancel: AbortController; result: Promise<string> } | undefined;
  router.route("POST", check, async ({ request }) => {
    auth.authorize(request);
    if (held()) {
      throw new HttpError(503, "Receiving mail is on hold.");
    }
    if (!checking) {
      const config = settings.read();
      const cancel = new AbortController();
      const signal = AbortSignal.any([stop.signal, cancel.signal]);
      const result = checkConnection(
        () => storage(slot, config, endpoint, app.clock, signal),
        () => store.encrypted(String(config["inbox.s3_bucket"]), String(config["inbox.s3_prefix"])),
      ).finally(() => {
        checking = undefined;
      });
      checking = { cancel, result };
    }
    const { cancel, result } = checking;
    const message = await result;
    if (held()) {
      throw new HttpError(503, "Receiving mail is on hold.");
    }
    if (cancel.signal.aborted) {
      return ok("Inbox settings changed. Check again.");
    }
    const { scannedBefore, outstanding } = store.scanStatus(
      Number(settings.read()["inbox.s3_keep_days"]),
    );
    const scan =
      scannedBefore === null
        ? "No complete scan of S3 yet since the start or the last settings change."
        : `All originals written to S3 before ${new Date(scannedBefore).toISOString().slice(0, 16).replace("T", " ")} UTC have been found.`;
    return ok(
      `${message} ${scan} ${outstanding} outstanding in addition to the messages under Undelivered mail.`,
    );
  });
  let started = false;
  let fail: ((error: unknown) => void) | undefined;
  function configure() {
    if (!fail || !active()) {
      return;
    }
    if (!started) {
      started = true;
      loops.start(fail);
    } else {
      loops.configure();
    }
  }
  const unsubscribe = settings.subscribe((next, previous) => {
    if (
      next["inbox.enabled"] !== previous["inbox.enabled"] ||
      next["inbox.s3_bucket"] !== previous["inbox.s3_bucket"] ||
      next["inbox.s3_prefix"] !== previous["inbox.s3_prefix"]
    ) {
      store.resetScan();
    }
    if (
      Object.keys(next).some(
        (key) =>
          key.startsWith("inbox.") && JSON.stringify(next[key]) !== JSON.stringify(previous[key]),
      )
    ) {
      refused = createRefusalLog(app.clock, attention);
      checking?.cancel.abort();
      configure();
    }
  });
  return {
    handle: (request: Request, peer: string) => router.handle(app, request, peer),
    retiring: store.retiring,
    retireAddresses: (slug: string) => store.retireAddresses(slug),
    addressesChanged: () => loops.addressesChanged(),
    counts: store.counts,
    start(onFail: (error: unknown) => void) {
      fail = onFail;
      configure();
    },
    stop() {
      unsubscribe();
      stop.abort();
      return loops.stop();
    },
  };
}
