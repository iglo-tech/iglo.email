// What this device remembers. A full or blocked storage never stops anything: the value then lives
// as long as the window does.
const memory = new Map<string, string>();

/** Whether the value will still be there after the window is closed. */
export function remember(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
    return false;
  }
  memory.delete(key);
  return true;
}

export const recall = (key: string): string | null => memory.get(key) ?? localStorage.getItem(key);

export function forget(key: string): void {
  memory.delete(key);
  localStorage.removeItem(key);
}

export const rememberedKeys = (prefix: string): Array<string> =>
  [...new Set([...Object.keys(localStorage), ...memory.keys()])].filter((key) =>
    key.startsWith(prefix),
  );
