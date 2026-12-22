import type { App } from "@/app";
import type { Router } from "@/server/router";
import type { InboxStore } from "@/inbox/store";
import type { createDelivery } from "@/inbox/deliver";
import type { Authentication } from "@/users/auth";
import type { InstanceAccess } from "@/inbox/api";
import type { InstanceSettingsReader } from "@/settings/instance";

export function createInboxImport(_options: {
  app: App;
  store: InboxStore;
  router: Router;
  auth: Authentication;
  deliver: ReturnType<typeof createDelivery>;
  instance: InstanceAccess | undefined;
  settings: InstanceSettingsReader;
}) {
  return {
    handle: async (_request: Request, _peer: string) => new Response(null, { status: 404 }),
    stop: async () => {},
  };
}
