// B120 r1 (D118): the converter's cases from the review, one test each. Each input is the reviewer's
// exact markup; the expected text is what a reader of the text part sees.
import { expect, test } from "bun:test";
import { plainText } from "@/messaging/plain";
import { createMessageBudget } from "@/templates/renderer";
import { asBody } from "@/test/read-body";
import { cpuMs } from "@/test/cpu-time";

const text = (html: string) => plainText(html, createMessageBudget());

const SIZE = 64 * 1024;
const ROUNDS = 5;
const STEP_BOUND = 8;
/** A capped shape's median at 256 KiB must sit under 1/CAP_SHARE of the worst linear case's median at that size. */
const CAP_SHARE = 8;
const median = (values: Array<number>) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

// B1: character references in an href decode once. `&amp;` is the HTML form of `&`, and the URL
// a reader follows has the parameter separator, not `amp;`.
test("an href's character references decode once: &amp; reads as &, and &amp;amp; stays a literal &amp;", async () => {
  expect(
    await text(
      '<a href="https://app.example.test/verify?token=abc&amp;email=ada%40example.test">Verify</a>',
    ),
  ).toBe("Verify <https://app.example.test/verify?token=abc&email=ada%40example.test>");
  expect(await text('<a href="https://e.test/?a=1&amp;amp;b=2">Go</a>')).toBe(
    "Go <https://e.test/?a=1&amp;b=2>",
  );
});

test("a style's character references decode once, so display&#58;none hides its element", async () => {
  expect(await text('<span style="display&#58;none">secret</span>after')).toBe("after");
});

// B2: text outside any element is kept, and inline boundaries keep their whitespace.
test("text outside any element is kept around an inline element", async () => {
  expect(await text("Hello Ada, your code is <b>1234</b>. Thanks!")).toBe(
    "Hello Ada, your code is 1234. Thanks!",
  );
});

test("inline boundaries keep their whitespace: <b>Hello</b> <i>World</i> reads Hello World", async () => {
  expect(await text("<b>Hello</b> <i>World</i>")).toBe("Hello World");
});

test("a link in a fragment keeps the text around it", async () => {
  expect(await text('Reset here: <a href="https://x/r?t=1">reset</a> within 1 hour.')).toBe(
    "Reset here: reset <https://x/r?t=1> within 1 hour.",
  );
});

test("a fragment with no tags at all is the text", async () => {
  expect(await text("Plain words only")).toBe("Plain words only");
});

// B3: nested links are linear. The review measured 41.6 s for 70k nested links before the fix. These
// inputs are past the cap, so they must have no text part; their cost is checked as a ratio below, not
// against a wall-clock bound, since an absolute bound fails on a loaded host.
test("70k nested links have no text part past the cap on open elements", async () => {
  const html = '<a href="x">'.repeat(70_000) + "t" + "</a>".repeat(70_000);
  // Past the 1024 cap on open elements (D118 r4), the message has no text part.
  expect(await text(html)).toBe("");
});

test("70k nested blocks have no text part past the cap on open elements", async () => {
  const html = "<div>".repeat(70_000) + "t" + "</div>".repeat(70_000);
  expect(await text(html)).toBe("");
});

// r4: every open element counts toward the cap, so nesting within it keeps its text.
test("nesting within the cap keeps its text: 200 nested <b> round-trip to t", async () => {
  expect(await text("<b>".repeat(200) + "t" + "</b>".repeat(200))).toBe("t");
});

// S1: a self-closing element in SVG or MathML does not fault the conversion.
test("self-closing SVG and MathML elements do not throw", async () => {
  for (const html of [
    "<svg><title/></svg>",
    '<svg style="display:none"/>',
    '<svg><a href="x"/></svg>',
    '<math><a href="x"/></math>',
    "<svg><title/>visible</svg>",
  ]) {
    expect(typeof (await text(html))).toBe("string");
  }
  expect(await text("<svg><title/>visible</svg>")).toBe("visible");
});

// S2: a hidden element whose end tag is implied (td, li, p) hides only its own content.
test("a hidden td with no end tag hides only its content: the next cell and the rows after show", async () => {
  const out = await text(
    '<table><tr><td style="display:none">x<td>visible cell</table><p>after</p>',
  );
  expect(out).toContain("visible cell");
  expect(out).toContain("after");
  expect(out).not.toContain("x");
});

test("a hidden li with no end tag hides only itself: the following items show", async () => {
  const out = await text('<ul><li style="display:none">h<li>v1<li>v2</ul>');
  expect(out).toContain("v1");
  expect(out).toContain("v2");
  expect(out).not.toContain("h");
});

test("a hidden p with no end tag hides only itself: the block that closes it shows", async () => {
  const out = await text('<p style="display:none">h<div>visible</div>');
  expect(out).toBe("visible");
});

// S4 / item 6: every conversion charges its own message budget.
test("the text is charged to the budget it was given, once", async () => {
  const budget = createMessageBudget();
  const out = await plainText("<p>Hello <b>there</b></p>", budget);
  expect(budget.bytes).toBe(Buffer.byteLength(out));
  const again = await plainText("<p>More</p>", budget);
  expect(budget.bytes).toBe(Buffer.byteLength(out) + Buffer.byteLength(again));
});

// Adopter follow-up (a): consecutive links that share an href write the URL once, and a link whose
// text is only a symbol is decoration with no URL of its own.
test("the adopter's row pattern, text <URL> → <URL>, reads text <URL>", async () => {
  expect(
    await text(
      '<p>Read the guide <a href="https://e.test/g">https://e.test/g</a> <a href="https://e.test/g">→</a></p>',
    ),
  ).toBe("Read the guide <https://e.test/g>");
});

test("consecutive links that share an href write the URL once", async () => {
  expect(await text('<a href="https://e.test/u">one</a> <a href="https://e.test/u">two</a>')).toBe(
    "one <https://e.test/u> two",
  );
});

// r2 B2: a symbol-only link is empty text. Its URL is written unless a same-href neighbour already
// wrote it, so a reader can still act on a link whose only text is a symbol.
test("a symbol-only link keeps its URL: See the new pricing → reads with its URL", async () => {
  expect(await text('<p>See the new pricing <a href="https://x/pricing">→</a></p>')).toBe(
    "See the new pricing <https://x/pricing>",
  );
});

test("symbol-only feedback links with different hrefs keep both URLs", async () => {
  expect(
    await text(
      '<p>Was this helpful? <a href="https://x/fb?v=up">👍</a> <a href="https://x/fb?v=down">👎</a></p>',
    ),
  ).toBe("Was this helpful? <https://x/fb?v=up> <https://x/fb?v=down>");
});

test("symbol-only rating links keep their URLs", async () => {
  expect(
    await text('<p>Rate: <a href="https://x/r?s=1">★</a><a href="https://x/r?s=2">★★</a></p>'),
  ).toBe("Rate: <https://x/r?s=1> <https://x/r?s=2>");
});

// r2 S1: an attribute reference without `;` is a legacy name, and a browser leaves it literal when
// `=` or a letter or digit follows it. A name that is not legacy stays literal.
test("a legacy name without ; followed by = stays literal in an href", async () => {
  expect(await text('<a href="https://x.example/?id=1&sect=news">news</a>')).toBe(
    "news <https://x.example/?id=1&sect=news>",
  );
  expect(await text('<a href="https://x.example/?id=1&reg=eu&copy=2">eu</a>')).toBe(
    "eu <https://x.example/?id=1&reg=eu&copy=2>",
  );
  expect(await text('<a href="https://x.example/?a=1&region=eu">eu</a>')).toBe(
    "eu <https://x.example/?a=1&region=eu>",
  );
});

// r2 nits: text decodes as a browser does. A legacy name without `;` decodes, a longer name that is
// not legacy does not, and a C1 numeric reference maps to Windows-1252.
test("text references decode as a browser does: &copy2026 is ©2026, &bull x stays literal", async () => {
  expect(await text("<p>Copyright &copy2026</p>")).toBe("Copyright ©2026");
  expect(await text("<p>a &bull x</p>")).toBe("a &bull x");
  expect(await text("<p>a&#150;b</p>")).toBe("a–b");
});

// r2 S3: center is a block.
test("center is a block: two centred lines are two lines, and same-href links keep their URLs", async () => {
  expect(await text("<center>One</center><center>Two</center>")).toBe("One\n\nTwo");
  expect(
    await text(
      '<center><a href="https://x/p">One</a></center><center><a href="https://x/p">Two</a></center>',
    ),
  ).toBe("One <https://x/p>\n\nTwo <https://x/p>");
});

// r2 S2: a head with no end tag ends at the body, so the body still converts.
test("an open head with no </head> ends at the body, and the body converts", async () => {
  expect(await text('<html><head><meta charset="utf-8"><title>T</title><body><p>Hello</p>')).toBe(
    "Hello",
  );
});

// r2 S4 and item 6: a link to a non-navigable scheme keeps its text and writes no URL.
test("data:, vbscript: and javascript: links keep their text and write no URL, however they are encoded", async () => {
  expect(await text('<a href="data:text/html,%3Cscript%3E">Open</a>')).toBe("Open");
  expect(await text('<a href="vbscript:msgbox">Run</a>')).toBe("Run");
  expect(await text('<a href="java&#9;script:alert(1)">Go</a>')).toBe("Go");
  expect(await text('<a href="&#1;javascript:alert(1)">Go</a>')).toBe("Go");
});

// r2 B1: nesting of each kind is bounded, and its cost grows with the input, not with its square. The
// cap on pending end-tag handlers is what bounds it (D118): past the cap a shape stops early, so its cost
// is bounded by the cap and it has no text part. Only the worst linear case below stays under the cap.
const MIB = 1024 * 1024;
const nested = {
  b: (n: number) => "<b>".repeat(n) + "t" + "</b>".repeat(n),
  div: (n: number) => "<div>".repeat(n) + "t" + "</div>".repeat(n),
  a: (n: number) => '<a href="x">'.repeat(n) + "t" + "</a>".repeat(n),
  li: (n: number) => "<ul><li>".repeat(n) + "t" + "</li></ul>".repeat(n),
  td: (n: number) => "<table><tr><td>".repeat(n) + "t" + "</td></tr></table>".repeat(n),
};
const bytesPerLevel: Record<keyof typeof nested, number> = {
  b: 7,
  div: 11,
  a: 16,
  li: 18,
  td: 34,
};
/** The nested input of one kind whose HTML is about `size` bytes. */
const nestedHtml = (kind: keyof typeof nested, size: number) =>
  nested[kind](Math.floor(size / bytesPerLevel[kind]));
for (const kind of asBody<Array<keyof typeof nested>>(Object.keys(nested))) {
  test(`1 MiB of nested ${kind} has no text part past the 1024 cap (D118)`, async () => {
    expect(await text(nestedHtml(kind, MIB))).toBe("");
  });
}

// S7: a URL cannot end the <…> early or carry a space into the text part.
test("a URL's > and whitespace are percent-encoded in the text part", async () => {
  expect(await text('<a href="https://evil.x/a> see <https://bank.x">Click</a>')).toBe(
    "Click <https://evil.x/a%3E%20see%20%3Chttps://bank.x>",
  );
});

// r3 B1: implied end tags leave the rewriter's end-tag handlers pending, so the cost grows with the
// number of implied ends, not with the stack. Each shape repeats a unit with an omitted end tag. The
// conversion gives up once it holds more handlers than its cap (D118), and past the cap the message has
// no text part. Each shape gets a test of that at 64 KiB.
const implied: Record<string, { unit: string; bytes: number }> = {
  "unclosed p": { unit: "<p>x<b>y</b>", bytes: 12 },
  "unclosed li": { unit: "<li>x<b>y</b>", bytes: 13 },
  "unclosed td": { unit: "<td>x<b>y</b>", bytes: 13 },
  "unclosed tr cell": { unit: "<tr><td>x<b>y</b>", bytes: 17 },
  "unclosed dd": { unit: "<dd>x<b>y</b>", bytes: 13 },
  "unclosed option": { unit: "<option>x<b>y</b>", bytes: 17 },
  // r4 (the stray end tag): each </q> searches every open element, so open spans and a stack of divs
  // closed by a stray end tag hit the same cap as the implied ends above.
  "unclosed span with stray end tags": { unit: "<span>x</q>", bytes: 11 },
  "div stack then stray end tags": { unit: "<p>x</q>", bytes: 8 },
};
const prefix: Record<string, string> = {
  "unclosed p": "",
  "unclosed li": "<ul>",
  "unclosed td": "<table><tr>",
  "unclosed tr cell": "<table>",
  "unclosed dd": "<dl>",
  "unclosed option": "<select>",
  "unclosed span with stray end tags": "",
  "div stack then stray end tags": "<div>".repeat(256),
};
/** The implied-end input of one kind whose HTML is about `size` bytes. */
const impliedHtml = (kind: string, size: number) =>
  prefix[kind]! + implied[kind]!.unit.repeat(Math.floor(size / implied[kind]!.bytes));
for (const kind of Object.keys(implied)) {
  // The cap, without timing: with the cap disabled, each of these shapes has text at this size, so the
  // test fails every shape then.
  test(`${kind} at 64 KiB has no text part: the end-tag cap stops it (D118)`, async () => {
    expect(await text(impliedHtml(kind, SIZE))).toBe("");
  });
}

// r4: the worst case the cap still allows: 1023 open elements, then stray end tags, each of which
// searches the open elements. It was one absolute sample under 1 s, which failed at 1006-1181 ms on a
// loaded host (B137). It is the only shape here that stays under the cap at every size, so its cost is
// real work at each size, and it is the one growth check. The capped shapes stop at the cap in a few
// milliseconds, where a ratio of two such times measured 13x and 19x under load and says nothing about
// linear work, so they are compared with this shape at one size, 256 KiB, and not with each other. It
// catches quadratic work on the output, such as joining the output parts every 64 writes.
const worstStrayEnds = (size: number) =>
  "<span>".repeat(1023) + "x</q>".repeat(Math.floor(size / 5));
/** One line break per five bytes: the "x<br>" growth step (B118b r3). */
const lineBreaks = (size: number) => "x<br>".repeat(Math.floor(size / 5));
/** The size the capped shapes are compared at: a conversion that runs past the cap is quadratic there. */
const CAP_SIZE = 4 * SIZE;
/** One conversion's CPU time, in milliseconds. */
const timed = async (html: string) => {
  const started = process.cpuUsage();
  await text(html);
  return cpuMs(started);
};
/**
 * Linear growth and the cap's stop, in the same rounds. The worst linear case is timed at 64 KiB, 256 KiB
 * and 1 MiB (1x, 4x and 16x): linear work gives about 4x for each 4x step and quadratic work about 16x, so a
 * bound of 8x per step sits a factor of 2 from each. Each capped shape (the nested kinds and the implied
 * ends) at 256 KiB stops at the cap and costs a few milliseconds, while a conversion that goes on past the
 * cap takes hundreds of milliseconds per shape there. Its median over the rounds must sit under 1/CAP_SHARE
 * of the worst linear case's median at the same size. Before the rounds, the linear reference is timed and
 * each capped shape runs once: a single sample at or above half the reference fails at once, so a regression
 * fails at the first slow shape and does not run every round. The times are CPU time, which
 * leaves out waiting for a busy host. Within a round every input runs in turn, so load that slows the CPU
 * itself slows them all, and each input's time is the median over the rounds. The whole test is 6 s of CPU
 * time, which took 54 s on a core shared with eight busy processes.
 */
test(`the worst linear case has each 4x step of input under ${STEP_BOUND}x, and each capped shape at 256 KiB stops (under 1/${CAP_SHARE} of it)`, async () => {
  const capped = [
    ...asBody<Array<keyof typeof nested>>(Object.keys(nested)).map((kind) => ({
      name: `nested ${kind}`,
      html: nestedHtml(kind, CAP_SIZE),
    })),
    ...Object.keys(implied).map((kind) => ({ name: kind, html: impliedHtml(kind, CAP_SIZE) })),
  ];
  // The single-sample bound is looser than 1/CAP_SHARE on purpose: a correct shape's single sample reached
  // 8.7 ms against a 12.3 ms bound on a loaded host, so that bound would flake. Half the reference still
  // fails the cost-only regression at once (736 ms per shape at 256 KiB).
  const reference: Array<number> = [];
  for (let round = 0; round < ROUNDS; round++) {
    reference.push(await timed(worstStrayEnds(CAP_SIZE)));
  }
  const grossLimit = median(reference) / 2;
  for (const c of capped) {
    expect({ shape: c.name, slow: (await timed(c.html)) >= grossLimit }).toEqual({
      shape: c.name,
      slow: false,
    });
  }
  // B118b r3: "x<br>" gets its own 64 KiB to 256 KiB step, which a per-emit join (the join mutant) makes
  // quadratic while the stray-end shape above does not.
  const inputs = [SIZE, 4 * SIZE, 16 * SIZE].map(worstStrayEnds).concat(
    [SIZE, 4 * SIZE].map(lineBreaks),
    capped.map((c) => c.html),
  );
  const samples = inputs.map((): Array<number> => []);
  for (let round = 0; round < ROUNDS; round++) {
    for (const [i, input] of inputs.entries()) {
      samples[i]!.push(await timed(input));
    }
  }
  const [one, four, sixteen, breakOne, breakFour, ...cappedTimes] = samples.map((times) =>
    median(times),
  );
  expect(four! / one!).toBeLessThan(STEP_BOUND);
  expect(sixteen! / four!).toBeLessThan(STEP_BOUND);
  expect(breakFour! / breakOne!).toBeLessThan(STEP_BOUND);
  const limit = four! / CAP_SHARE;
  expect(capped.flatMap((c, i) => (cappedTimes[i]! >= limit ? [c.name] : []))).toEqual([]);
}, 120_000);

test("a message past the implied-end cap gives no text part, and its HTML is still converted by the caller", async () => {
  expect(await text("<p>x".repeat(4000))).toBe("");
});

// r3 leftovers: an entity-encoded scheme separator is a scheme separator (the rewriter returns the
// attribute as written, so the decoder must know the name), and a select keeps its options apart.
test("an entity-encoded scheme separator is dropped like javascript:", async () => {
  expect(await text('<a href="javascript&colon;alert(1)">Go</a>')).toBe("Go");
  expect(await text('<a href="javascript&Tab;:alert(1)">Go</a>')).toBe("Go");
});

test("an option list stays apart from the text after it: a, b and after are separate words", async () => {
  const out = await text("<select><option>a<option>b</select>after");
  expect(out).toMatch(/a\s+b\s+after/);
  expect(out).not.toContain("abafter");
});
