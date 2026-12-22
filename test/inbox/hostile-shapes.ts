/** Messages that take a renderer quadratic time, each of about `size` bytes. */
export function hostileShapes(size: number) {
  const fill = (part: string) => part.repeat(Math.floor(size / part.length));
  let attributes = "";
  for (let n = 0; attributes.length < size; n++) {
    attributes += ` a${n}`;
  }
  const shapes: Array<{ name: string; html?: string; text?: string }> = [
    { name: "punctuation", text: `https://${fill(")")}x` },
    { name: "nested cid", html: `<p style="${fill("url(cid:")}">x</p>` },
    { name: "one attribute", html: `<div${fill(" a")}>x</div>` },
    { name: "many attributes", html: `<div${attributes}>x</div>` },
    // Just below the number of tags past which a message is shown as text at once.
    {
      name: "unmatched end tags",
      html: `${"<div>".repeat(Math.min(size / 10, 99_000))}${"</p>".repeat(Math.min(size / 10, 99_000))}`,
    },
  ];
  return shapes.map(({ name, html = "", text = "" }) => ({ name, html, text }));
}
