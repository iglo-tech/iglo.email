import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorText } from "@/web/inbox/lib/api";
import { enablePush } from "@/web/inbox/lib/push";
import { keys } from "@/web/inbox/lib/queries";
import { useUI } from "@/web/inbox/state/ui";

/** Turns notifications on here, from a click. `enable` resolves to whether they are. */
export function useEnableNotifications() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const [isBusy, setBusy] = useState(false);
  const enable = async (): Promise<boolean> => {
    setBusy(true);
    let isOn = false;
    try {
      const result = await enablePush();
      if (typeof result === "object") {
        isOn = true;
        client.setQueryData(keys.thisDevice, result);
        useUI.getState().setPushEnded(false);
        toasts.add({ title: "Notifications are on", variant: "success" });
      }
    } catch (error) {
      toasts.add({
        title: "Notifications weren't turned on",
        description: errorText(error),
        variant: "error",
      });
    }
    setBusy(false);
    void client.invalidateQueries({ queryKey: keys.devices });
    return isOn;
  };
  return { enable, isBusy };
}
