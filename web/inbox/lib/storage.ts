// What this device remembers. Whether it can is decided once: at the start, and for good at the first
// write that fails. From then on values live as long as the window does.
const PROBE = "iglo-inbox-probe";
const memory = new Map<string, string>();
const listeners = new Set<() => void>();

/** Browsers can deny storage altogether, so even looking at it can throw. */
function tryStorage<T>(use: (storage: Storage) => T): T | null {
  try {
    return use(localStorage);
  } catch {
    return null;
  }
}

const tryWrite = (key: string, value: string): boolean =>
  tryStorage((storage) => {
    storage.setItem(key, value);
    return true;
  }) ?? false;

let isKeeping = tryWrite(PROBE, "1");
tryStorage((storage) => storage.removeItem(PROBE));

/** Whether what is remembered from now on is still there after the window is closed. */
export const isStorageWorking = (): boolean => isKeeping;

export function onStorageLost(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the value will still be there after the window is closed. */
export function remember(key: string, value: string): boolean {
  if (isKeeping && tryWrite(key, value)) {
    memory.delete(key);
    return true;
  }
  memory.set(key, value);
  if (isKeeping) {
    isKeeping = false;
    for (const listener of listeners) {
      listener();
    }
  }
  return false;
}

export const recall = (key: string): string | null =>
  memory.get(key) ?? tryStorage((storage) => storage.getItem(key));

export function forget(key: string): void {
  memory.delete(key);
  tryStorage((storage) => storage.removeItem(key));
}

const startingWith = (keys: Iterable<string>, prefix: string): Array<string> =>
  [...keys].filter((key) => key.startsWith(prefix));

export const rememberedKeys = (prefix: string): Array<string> =>
  startingWith(
    new Set([...(tryStorage((storage) => Object.keys(storage)) ?? []), ...memory.keys()]),
    prefix,
  );

/** The ones that end with the window. */
export const unkeptKeys = (prefix: string): Array<string> => startingWith(memory.keys(), prefix);
