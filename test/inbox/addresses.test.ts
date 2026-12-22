import { expect, test } from "bun:test";
import type { Address, Message } from "@/inbox/types";
import {
  formatAddress,
  hasMoreRecipients,
  isAddress,
  parseAddresses,
  replyRecipients,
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
  sender_check: "verified",
  has_virus: false,
  attachments: [],
  resend_draft_uuid: null,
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
