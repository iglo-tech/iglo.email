import { expect, test } from "bun:test";
import { formatAddress, replyRecipients } from "@/inbox/reply";
import type { Address, Message } from "@/inbox/types";
import {
  hasMoreRecipients,
  isAddress,
  parseAddresses,
  takePasted,
  takeTyped,
} from "@/web/inbox/lib/addresses";

const person = (address: string, name = ""): Address => ({ name, address });
const nora = person("nora@fjord.example", "Nora Lindqvist");
const me = person("hello@acme.example", "Acme");
const tomas = person("tomas@fjord.example");
const own = new Set(["hello@acme.example", "robin@acme.example"]);

const message = (fields: Partial<Message>): Message => ({
  uuid: "m",
  thread_uuid: "t",
  mailbox_uuid: "b",
  direction: "inbound",
  status: "received",
  status_detail: "",
  refused: [],
  is_read: true,
  from: nora,
  to: [me],
  cc: [],
  bcc: [],
  reply_to: [],
  delivered_to: "hello@acme.example",
  subject: "",
  snippet: "",
  message_at: "2026-01-01T00:00:00.000Z",
  has_remote_images: false,
  sender: {
    level: "verified",
    domain: "fjord.example",
    spf: "pass",
    dkim: "pass",
    dmarc: "pass",
    claims: null,
    several_senders: false,
    reply_to: null,
  },
  has_virus: false,
  has_dangerous_attachment: false,
  filter_hits: [],
  attachments: [],
  resend_draft_uuid: null,
  sent_revision: null,
  ...fields,
});

test("typed and pasted recipients are split at separators outside quotes", () => {
  expect(
    parseAddresses('"Kowalski, Jan" <jan@example.com>; nora@fjord.example,\nTomás <t@example.com>'),
  ).toEqual([
    person("jan@example.com", "Kowalski, Jan"),
    person("nora@fjord.example"),
    person("t@example.com", "Tomás"),
  ]);
  const jan = person("jan@example.com", "Kowalski, Jan");
  expect(parseAddresses(formatAddress(jan))).toEqual([jan]);
});

test("a recipient is taken in at a separator, and never inside quotes", () => {
  const jane = person("jane@example.com", "Doe, Jane");
  const cases: Array<[string, ReturnType<typeof takeTyped>]> = [
    ["nora@fjord.example", { people: [], rest: "nora@fjord.example" }],
    ["nora@fjord.example,", { people: [person("nora@fjord.example")], rest: "" }],
    ['"Doe,', { people: [], rest: '"Doe,' }],
    ['"Doe, Jane" <jane@example.com>', { people: [], rest: '"Doe, Jane" <jane@example.com>' }],
    ['"Doe, Jane" <jane@example.com>, ', { people: [jane], rest: "" }],
    ['"Doe, Jane" <jane@example.com>; no', { people: [jane], rest: "no" }],
    [", ", { people: [], rest: "" }],
  ];
  for (const [text, taken] of cases) {
    expect(takeTyped(text), text).toEqual(taken);
  }
});

test("a paste takes in or keeps what was there", () => {
  const legal = person("legal@example.com");
  const jane = person("jane@example.com", "Doe, Jane");
  const cases: Array<[string, string, string, ReturnType<typeof takePasted>]> = [
    ["", "legal@example.com", "", { people: [legal], rest: "" }],
    [
      '"Doe, Jane" <jane@example.com>, ',
      "legal@example.com",
      "",
      { people: [jane, legal], rest: "" },
    ],
    [
      "jane@example.com",
      "legal@example.com",
      "",
      { people: [person("jane@example.com"), legal], rest: "" },
    ],
    ["nora", "legal@example.com", "", { people: [legal], rest: "nora" }],
    ["", "legal@example.com", "nora", { people: [legal], rest: "nora" }],
    ['"Doe, Jane" ', "<jane@example.com>", "", { people: [jane], rest: "" }],
    ['"Doe, ', 'Jane" <jane@example.com>', "", { people: [jane], rest: "" }],
    ['"Doe, Jane', "legal@example.com", "", null],
    ["jane@", "example.com", "", null],
    [
      "",
      '"Doe, Jane" <jane@example.com>\nlegal@example.com',
      "",
      { people: [jane, legal], rest: "" },
    ],
  ];
  for (const [before, pasted, after, taken] of cases) {
    expect(takePasted(before, pasted, after), `${before}|${pasted}|${after}`).toEqual(taken);
  }
});

test("only whole addresses count as addresses", () => {
  expect(["a@b.example", "a@b", "a b@c.example", "@b.example", ""].map(isAddress)).toEqual([
    true,
    false,
    false,
    false,
    false,
  ]);
});

test("a reply goes to the sender, a reply to all also to the others but never to me", () => {
  const received = message({ to: [me, tomas], cc: [person("Robin@acme.example"), nora] });
  expect(replyRecipients(received, own, false)).toEqual({ to: [nora], cc: [] });
  expect(replyRecipients(received, own, true)).toEqual({ to: [nora], cc: [tomas] });
  expect(hasMoreRecipients(message({}), own)).toBe(false);
});

test("Reply-To wins over the sender", () => {
  const list = person("list@example.com");
  expect(replyRecipients(message({ reply_to: [list] }), own, false).to).toEqual([list]);
});

test("the catch-all address a message came to is mine too", () => {
  const anything = person("anything@acme.example");
  const received = message({ to: [anything], delivered_to: "anything@acme.example" });
  expect(hasMoreRecipients(received, own)).toBe(false);
});

test("answering my own message writes to the same people again", () => {
  const sent = message({ direction: "outbound", from: me, to: [nora], cc: [tomas] });
  expect(replyRecipients(sent, own, true)).toEqual({ to: [nora], cc: [tomas] });
});
