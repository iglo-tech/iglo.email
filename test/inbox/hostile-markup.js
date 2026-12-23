// Markup that HTMLRewriter and a browser read differently, for the unit tests and for
// test/e2e/specs/inbox-document.e2e.js, which runs in Node.
const run = "window.__hostile=1";
const payloads = [
  `<meta http-equiv=refresh content='0;url=https://attacker.example/open'>`,
  `<img src=x onerror='${run}'>`,
  `<iframe src='https://attacker.example/frame'></iframe>`,
  `<link rel=stylesheet href='https://attacker.example/c.css'>`,
  `<script>${run}</script>`,
  `<form action='https://attacker.example/form'><button>x</button></form>`,
];

/** After a self-closed `svg` or `math`, HTMLRewriter reads a style as elements. */
export const selfClosed = ["svg", "math"].flatMap((name) =>
  payloads.map(
    (payload) =>
      `<p>Hello</p><${name}/><style><b title="</style>${payload}">x</b></style><p>there</p>`,
  ),
);

/** What the sanitizer itself could have written, but for what it adds. */
const own = [
  `<a href="https://attacker.example/">x</a>`,
  `<div data-quote="">x</div>`,
  `<b class="x">x</b>`,
];
const quoted = [...payloads, ...own].flatMap((payload) => [
  payload,
  `<b title="${payload}">`,
  `<b title="</style>${payload}">`,
  `<b title="</title>${payload}" title="${payload}">`,
  `<p title="--&gt;${payload.replaceAll("<", "&lt;")}">`,
  `</p title="${payload}">`,
  `</p title='>${payload}'>`,
  `<![CDATA[${payload}]]>`,
  `<!--${payload}-->`,
]);
const names =
  "svg math style title textarea xmp noscript noembed noframes iframe template plaintext script select table tr td p b a div blockquote body foreignobject mtext annotation-xml desc".split(
    " ",
  );
const pieces = [
  ...quoted,
  ...names.flatMap((name) => [`<${name}>`, `<${name}/>`, `</${name}>`]),
  ..."<!-- --> --!> <![CDATA[ ]]> <?xml <! </ < > \" ' = <p<b &lt; text \n \0".split(" "),
  '<a title="',
  "<a href='javascript:1' ",
  "<img src=x ",
];

/** `count` documents of random pieces, the same ones for the same seed. */
export function fuzz(count, seed) {
  let state = seed;
  const below = (limit) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: 2 + below(12) }, () => pieces[below(pieces.length)]).join(""),
  );
}
