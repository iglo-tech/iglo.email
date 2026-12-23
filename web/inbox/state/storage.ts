import { useSyncExternalStore } from "react";
import { isStorageWorking, onStorageLost } from "@/web/inbox/lib/storage";

export const useIsStorageWorking = (): boolean =>
  useSyncExternalStore(onStorageLost, isStorageWorking);
