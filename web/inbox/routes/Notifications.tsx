import { Banner, Button, useKumoToastManager } from "@cloudflare/kumo";
import { BellIcon, ExportIcon, PlusSquareIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { PushSubscriptionRecord } from "@/inbox/types";
import { ConfirmDialog } from "@/web/inbox/components/ConfirmDialog";
import { LoadError, Loading } from "@/web/inbox/components/Loading";
import { api, errorText } from "@/web/inbox/lib/api";
import { messageDate } from "@/web/inbox/lib/format";
import {
  disablePush,
  enablePush,
  needsHomeScreen,
  supportsPush,
  syncPush,
} from "@/web/inbox/lib/push";
import { keys } from "@/web/inbox/lib/queries";

function HomeScreenSteps() {
  return (
    <section className="rounded-lg border border-kumo-line p-4">
      <h2 className="mb-1 text-base font-semibold">Add this app to your Home Screen</h2>
      <p className="mb-3 text-sm text-kumo-subtle">
        iPhone and iPad only send notifications to apps on the Home Screen.
      </p>
      <ol className="list-decimal space-y-2 pl-5 text-sm">
        <li>
          Tap{" "}
          <span className="inline-flex items-center gap-1 font-medium">
            <ExportIcon size={16} aria-hidden /> Share
          </span>{" "}
          in Safari.
        </li>
        <li>
          Choose{" "}
          <span className="inline-flex items-center gap-1 font-medium">
            <PlusSquareIcon size={16} aria-hidden /> Add to Home Screen
          </span>
          .
        </li>
        <li>Open the Inbox app from there and come back to this page.</li>
      </ol>
      <p className="mt-3 text-sm text-kumo-subtle">You need iOS 16.4 or newer.</p>
    </section>
  );
}

function ThisDevice({ isOn, onChange }: { readonly isOn: boolean; readonly onChange: () => void }) {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const [isBusy, setBusy] = useState(false);
  if (needsHomeScreen()) {
    return <HomeScreenSteps />;
  }
  if (!supportsPush()) {
    return (
      <Banner
        variant="secondary"
        description="This browser can't show notifications. Try Chrome, Edge, Firefox or Safari."
      />
    );
  }
  if (Notification.permission === "denied") {
    return (
      <Banner
        variant="alert"
        title="Notifications are blocked for this site"
        description="Allow them in your browser's settings for this site, then reload this page."
      />
    );
  }
  const enable = async () => {
    setBusy(true);
    try {
      const result = await enablePush();
      if (typeof result === "object") {
        client.setQueryData(["push-this-device"], result);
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
    onChange();
  };
  return isOn ? (
    <p className="flex items-center gap-2 text-sm">
      <BellIcon size={18} weight="fill" className="text-kumo-brand" aria-hidden />
      Notifications are on for this device.
    </p>
  ) : (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-kumo-line p-4">
      <div className="min-w-0 flex-1 basis-60">
        <h2 className="text-base font-semibold">Know when mail arrives</h2>
        <p className="text-sm text-kumo-subtle">
          Get a notification on this device, even when the app is closed.
        </p>
      </div>
      <Button
        variant="primary"
        className="max-md:h-11"
        loading={isBusy}
        onClick={() => void enable()}
      >
        Turn on notifications
      </Button>
    </section>
  );
}

function deviceState(device: PushSubscriptionRecord): string {
  if (device.last_error) {
    return `The last notification failed: ${device.last_error}`;
  }
  return device.last_success_at
    ? `Last notification ${messageDate(device.last_success_at)}`
    : `Added ${messageDate(device.created_at)}`;
}

export function NotificationSettings() {
  const client = useQueryClient();
  const toasts = useKumoToastManager();
  const devices = useQuery({ queryKey: keys.devices, queryFn: api.pushDevices });
  const own = useQuery({
    queryKey: ["push-this-device"],
    queryFn: () => syncPush(),
    staleTime: Infinity,
  });
  const [doomed, setDoomed] = useState<PushSubscriptionRecord | null>(null);
  const [testing, setTesting] = useState("");
  const ownUuid = own.data?.uuid;
  const refresh = () => void client.invalidateQueries({ queryKey: keys.devices });

  const test = async (device: PushSubscriptionRecord) => {
    setTesting(device.uuid);
    try {
      const { accepted, error } = await api.testPush(device.uuid);
      toasts.add(
        accepted
          ? { title: "Sent", description: `It should show up on ${device.label} in a moment.` }
          : { title: "It wasn't sent", description: error ?? "", variant: "error" },
      );
    } catch (error) {
      toasts.add({ title: "It wasn't sent", description: errorText(error), variant: "error" });
    }
    setTesting("");
    refresh();
  };

  const remove = async (device: PushSubscriptionRecord) => {
    try {
      if (device.uuid === ownUuid) {
        await disablePush(device);
        client.setQueryData(["push-this-device"], null);
      } else {
        await api.deletePush(device.uuid);
      }
    } catch (error) {
      toasts.add({ title: "That didn't work", description: errorText(error), variant: "error" });
    }
    refresh();
  };

  return (
    <div className="space-y-8">
      <ThisDevice isOn={Boolean(ownUuid)} onChange={refresh} />
      <section>
        <h2 className="mb-2 text-base font-semibold">Devices with notifications</h2>
        {devices.isPending ? (
          <Loading label="Loading your devices" />
        ) : devices.isError ? (
          <LoadError error={devices.error} onRetry={() => void devices.refetch()} />
        ) : devices.data.length === 0 ? (
          <p className="text-sm text-kumo-subtle">None yet.</p>
        ) : (
          <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
            {devices.data.map((device) => (
              <li
                key={device.uuid}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm"
              >
                <div className="min-w-0 flex-1 basis-52">
                  <p className="font-medium">
                    {device.label}
                    {device.uuid === ownUuid && (
                      <span className="font-normal text-kumo-subtle"> · this device</span>
                    )}
                  </p>
                  <p className={device.last_error ? "text-kumo-danger" : "text-kumo-subtle"}>
                    {deviceState(device)}
                  </p>
                </div>
                <Button
                  size="sm"
                  className="max-md:h-11"
                  loading={testing === device.uuid}
                  onClick={() => void test(device)}
                >
                  Send a test
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:h-11"
                  onClick={() => setDoomed(device)}
                >
                  {device.uuid === ownUuid ? "Turn off" : "Remove"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ConfirmDialog
        isOpen={doomed !== null}
        title={
          doomed?.uuid === ownUuid
            ? "Turn off notifications here?"
            : `Stop notifications on ${doomed?.label ?? "this device"}?`
        }
        confirm={doomed?.uuid === ownUuid ? "Turn off" : "Stop"}
        onClose={() => setDoomed(null)}
        onConfirm={async () => {
          if (doomed) {
            await remove(doomed);
          }
        }}
      >
        {doomed?.uuid === ownUuid
          ? "You can turn them on again at any time."
          : "They come back if someone opens this app there again while signed in. To prevent that, sign out on that device."}
      </ConfirmDialog>
    </div>
  );
}
