import type { Database } from "bun:sqlite";
import type { Dispatcher } from "@/messaging/dispatcher";
import type { SesAccount } from "@/messaging/ses-account";
import { HttpError } from "@/server/response";
import { refuseWhileHeld } from "@/settings/hold";
import type { InstanceSettingsReader } from "@/settings/instance";
import { sendPolicy } from "@/validation/policy";
import type { AddressValidation } from "@/validation/validator";

/** Only scopedDraftRoutes can supply the owner grant and the validated, currently unmapped From. */
export function createInstanceSender(options: {
  db: Database;
  settings: InstanceSettingsReader;
  dispatcher: Dispatcher;
  validation: AddressValidation;
  ses: Pick<SesAccount, "current" | "held">;
  rootUrl: string;
}) {
  const { db, settings, dispatcher, validation, ses, rootUrl } = options;
  const policy = sendPolicy(validation);
  const refuse = () => {
    refuseWhileHeld(db);
    const { configured, snapshot, error } = ses.current();
    if (
      dispatcher.closed ||
      !configured ||
      error ||
      !snapshot?.sendingEnabled ||
      !(snapshot.maxSendRate > 0) ||
      ses.held()
    ) {
      throw new HttpError(503, "The instance cannot confirm available SES sending capacity.");
    }
  };
  const sender = dispatcher.sender({
    rootUrl: () => rootUrl,
    copyAllowed: (address) => !policy.skipReason(address),
    refuse,
  });
  return (address: string) => {
    const current = settings.read();
    const allowed: unknown = current["inbox.owner_senders"];
    if (
      current["inbox.enabled"] !== true ||
      !Array.isArray(allowed) ||
      !allowed.includes(address)
    ) {
      return;
    }
    return {
      address,
      sender,
      policy,
      revalidate() {
        if (current !== settings.read() || current["validation.enabled"] !== true) {
          throw new HttpError(403, "Check the instance sender and address validation settings.");
        }
        refuse();
      },
    };
  };
}
