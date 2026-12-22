import type { App } from "@/app";
import type { InstanceAuth } from "@/users/instance-auth";

export function createInboxApp(_app: App, _auth: InstanceAuth) {
  return async (_request: Request, _peer: string, _redirectProject: string | null) =>
    new Response(null, { status: 404 });
}
