import { InboxStore } from "@/inbox/store";
import { createInboxPurge } from "@/inbox/purge";
import type { ParserSlot } from "@/inbox/deliver";
import { createDelivery } from "@/inbox/deliver";
import { createInboxApi } from "@/inbox/api";
import { createInboxImport } from "@/inbox/import-routes";
import type { Settlement } from "@/inbox/store";
import type { InstanceSettingsReader } from "@/settings/instance";

export async function createProjectInbox(
  options: Omit<Parameters<typeof createInboxApi>[0], "store"> & {
    settings: InstanceSettingsReader;
    parser: ParserSlot;
  },
) {
  const { app } = options;
  const store = new InboxStore(app.db, app.bootstrap.dataDir, app.clock);
  await store.prepare();
  const purge = createInboxPurge(store, app.logger);
  const deliver = createDelivery(store, undefined, options.parser);
  const api = createInboxApi({ ...options, store });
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
    copyState: (mailbox: string, digest: string, expected?: string) =>
      store.copyState(mailbox, digest, expected),
    routingHistory: (since: string, digests?: Array<string>) =>
      store.routingHistory(since, digests),
    mailboxLookup: () => store.mailboxLookup(),
    mailboxFor: (address: string) => store.mailboxFor(address),
    hasDomain: (domain: string) => store.hasDomain(domain),
    deliver,
    unread: (limit: number) => store.unread(limit),
    sendsMail,
    handle: (request: Request, peer: string) =>
      new URL(request.url).pathname.startsWith(
        "/api/instance/inbox/projects/" + options.slug + "/import/",
      )
        ? importer.handle(request, peer)
        : api(request, peer),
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
  "mailboxFor" | "mailboxLookup" | "deliver" | "unread" | "copyState" | "routingHistory"
> & {
  slug: string;
  name: string;
};
