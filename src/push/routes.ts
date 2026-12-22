import type { App } from "@/app";
import type { RoutedInbox } from "@/inbox/project";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { InstanceAuth } from "@/users/instance-auth";

export function createPush(_options: {
  app: App;
  auth: InstanceAuth;
  settings: InstanceSettingsReader;
  projects: () => Array<RoutedInbox>;
  counts: () => { waiting: number; unrouted: number };
}) {
  return {
    handle: async (_request: Request, _peer: string) => new Response(null, { status: 404 }),
    start(_fail: (error: unknown) => void) {},
    stop: async () => {},
  };
}
