import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { createRealClock } from "@/clock";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createRenderer } from "@/inbox/renderer";
import { scopedDraftRoutes } from "@/inbox/scoped-drafts";
import type { InboxScope } from "@/inbox/scope";
import { ScopedInboxReads } from "@/inbox/scoped-reads";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import type { Sender } from "@/messaging/dispatcher";
import type { Outcome } from "@/messaging/email";
import { domainRevision, domainSnapshot, updateDomains } from "@/projects/domains";
import { createRegistry } from "@/projects/registry";
import { HttpError } from "@/server/response";
import { createByteGate } from "@/tx/gate";

export const owner = { kind: "owner" } as const;
export const primary = "owner@unmapped.test",
  alias = "team@mapped.test";
export async function drafts(staged = true) {
  const dir = mkdtempSync(join(tmpdir(), "drafts-"));
  const clock = createRealClock();
  const db = openDatabase(dir, staged ? "instance.db" : "iglo-email.db");
  runMigrations(db, dir, clock, staged ? instanceMigrations : productionMigrations);
  const store = new InboxStore(db, dir, clock);
  await store.prepare();
  const mailbox = store.saveMailbox({
    address: primary,
    aliases: [{ address: alias, display_name: "Team" }],
  }).uuid;
  const input = {
    mailbox,
    from: alias,
    to: [{ name: "A", address: "a@away.test" }],
    cc: [],
    bcc: [],
    subject: "test",
    html: "",
  };
  const attachments = createByteGate({ clock, maxBytes: 10_000_000, maxHolders: 4, waitMs: 1000 });
  const sink: Array<string> = [];
  const state = {
    configured: false,
    instanceSender: undefined as Parameters<typeof scopedDraftRoutes>[0]["instanceSender"],
    blocked: false,
    held: false,
    unknown: false,
    render: () => {},
    upload: (): void | Promise<void> => {},
    encode: () => {},
  };
  const renderer = {
    ...createRenderer({ clock, slots: attachments }),
    async plain(load: () => string) {
      state.render();
      return load();
    },
  };
  const sender: Pick<Sender, "compose"> = {
    compose(message, checks) {
      const messageId = crypto.randomUUID() + "@local.test";
      return {
        messageId,
        signed: false,
        raw: () =>
          Readable.from(
            (async function* () {
              yield Buffer.from("From: " + message.from + "\r\n\r\n");
              for (const part of message.attachments ?? []) {
                yield await buffer(part.content);
              }
              state.encode();
            })(),
          ),
        send(source) {
          checks.refuse();
          const result = async (): Promise<Outcome> => {
            sink.push((await buffer(source)).toString());
            return {
              messageId,
              status: state.unknown ? "ambiguous" : "accepted",
              stage: "smtp-complete",
              accepted: message.to,
              rejected: [],
            };
          };
          return { messageId, result: result() };
        },
      };
    },
  };
  function assign(domain: string, project_id: string | null) {
    updateDomains(db, domainRevision(db), [{ domain, project_id }]);
  }
  function project(): InboxScope {
    createRegistry(db, clock).add({ slug: "alpha", name: "Alpha", hostname: "alpha.test" });
    const id = must(domainSnapshot(db).projects[0], "project").id;
    assign("mapped.test", id);
    return { kind: "project", id };
  }
  const transport = {
    sender,
    policy: { skipReason: () => (state.blocked ? "address_rejected:blocked" : null) },
    revalidate() {
      if (state.held) {
        throw new HttpError(503);
      }
    },
  };
  const routes = scopedDraftRoutes({
    store,
    db,
    renderer,
    attachments,
    assertWritable: transport.revalidate,
    sendingProject(domain) {
      if (domain !== "mapped.test") {
        throw new Error("borrowed project");
      }
      return { ...transport, id: must(domainSnapshot(db).projects[0], "project").id };
    },
    instanceSender: (address) =>
      state.instanceSender
        ? state.instanceSender(address)
        : state.configured
          ? { ...transport, address: primary }
          : undefined,
  });
  function call(
    scope: InboxScope,
    method: string,
    path: string,
    fields: Record<string, unknown> = {},
    uuid = "",
    attachment = "",
    draftRevision = 0,
    token?: string,
  ) {
    const route = must(
      routes.find((r) => r.path === path && r.method === method),
      "route",
    );
    const reads = new ScopedInboxReads(db, scope);
    const revision = reads.revision();
    const query = new URLSearchParams({
      revision: token ?? revision,
      draft_revision: String(draftRevision),
    });
    const form = new FormData();
    form.append("file", new File(["secret"], "test.txt"));
    const request = new Request("http://local.test", { method, body: form });
    return route.handler({
      request,
      params: { uuid, attachment },
      reads,
      scope,
      revision,
      query,
      revalidate() {},
      json: async () => new Map(Object.entries(fields)),
      body: async () => {
        await state.upload();
        return request.bytes();
      },
    });
  }
  return {
    store,
    db,
    input,
    sink,
    state,
    project,
    assign,
    call,
    transport,
    renderer,
    attachments,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
