/** "Safari on iPhone": how the device is called in the list. */
export function deviceLabel(agent: string, touchPoints: number): string {
  const browser =
    [
      ["Edg", "Edge"],
      ["OPR/", "Opera"],
      ["SamsungBrowser", "Samsung Internet"],
      ["Firefox|FxiOS", "Firefox"],
      ["Chrome|CriOS", "Chrome"],
      ["Safari", "Safari"],
    ].find(([pattern]) => new RegExp(pattern ?? "").test(agent))?.[1] ?? "Browser";
  const system = [
    ["iPhone", "iPhone"],
    ["iPad", "iPad"],
    ["Android", "Android"],
    ["Macintosh", touchPoints > 1 ? "iPad" : "Mac"],
    ["Windows", "Windows"],
    ["CrOS", "Chromebook"],
    ["Linux", "Linux"],
  ].find(([pattern]) => new RegExp(pattern ?? "").test(agent))?.[1];
  return system ? `${browser} on ${system}` : browser;
}
