import type { App } from "@/app";
import type { SnsClient } from "@/bounces/ses";
import type { RoutedInbox } from "@/inbox/project";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { InstanceAuth } from "@/users/instance-auth";

export function createIntake({
  app,
}: {
  app: App;
  auth: InstanceAuth;
  settings: InstanceSettingsReader;
  projects: () => Array<RoutedInbox>;
  sns: SnsClient;
}) {
  const count = (state: string) =>
    Number(
      app.db
        .query<{ n: bigint }, [string]>("SELECT count(*) n FROM inbox_intake WHERE state=?")
        .get(state)?.n ?? 0,
    );
  return {
    handle: async (_request: Request, _peer: string) => new Response(null, { status: 404 }),
    addressesChanged() {
      app.db.run("UPDATE inbox_intake SET next_attempt_at=? WHERE state='unrouted'", [
        app.clock.now().toISOString(),
      ]);
    },
    counts: () => {
      return { waiting: count("pending"), unrouted: count("unrouted") };
    },
    start(_fail: (error: unknown) => void) {},
    stop: async () => {},
  };
}
