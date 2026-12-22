import type { App } from "@/app";
import type { InboxStore } from "@/inbox/store";
import type { Authentication } from "@/users/auth";
import type { InstanceAuth } from "@/users/instance-auth";
import type { AddressPolicy } from "@/validation/policy";
import type { Sender } from "@/messaging/dispatcher";
import type { Router } from "@/server/router";
import type { PushPayload } from "@/inbox/types";

export interface InstanceAccess {
  auth(): InstanceAuth;
  heldElsewhere(address: string, domain: boolean): boolean;
  addressesChanged(): void;
  push: (payload: PushPayload) => void;
}

export function createInboxApi(_options: {
  app: App;
  store: InboxStore;
  slug: string;
  router: Router;
  auth: Authentication;
  policy: AddressPolicy;
  sender: Sender;
  instance: InstanceAccess | undefined;
}) {
  return async (_request: Request, _peer: string) => new Response(null, { status: 404 });
}
