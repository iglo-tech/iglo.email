// What an inbox token may do is decided below the tools (D221), so no tool, present or future, can
// ask for more. The tools never try these, so the tests ask the inbox behind them directly.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgentInbox } from "@/inbox/agent";
import type { AgentOperation } from "@/inbox/agent";
import { AgentTokens } from "@/inbox/agent-tokens";
import type { Room } from "@/inbox/body";
import { openInstanceDatabase } from "@/projects/instance";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import { createByteGate } from "@/tx/gate";

const OPEN = [
  "GET /mailboxes",
  "GET /threads",
  "GET /threads/:uuid",
  "GET /messages/:uuid",
  "GET /messages/:uuid/quote",
  "GET /attachments/:uuid",
  "GET /drafts/:uuid",
  "POST /drafts",
  "PUT /drafts/:uuid",
  "DELETE /drafts/:uuid",
  "PATCH /threads",
];
const CLOSED = [
  "POST /drafts/:uuid/send",
  "POST /messages/:uuid/resend",
  "DELETE /threads",
  "GET /messages/:uuid/raw",
  "POST /mailboxes",
  "PUT /mailboxes/:uuid",
  "DELETE /mailboxes/:uuid",
  "POST /import/imap",
];
const uuid = "11111111-2222-4333-8444-555555555555";

let root: string;
let db: Database;
let tokens: AgentTokens;
let ran: Array<string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "iglo-agent-boundary-"));
  const clock = new TestClock();
  db = openInstanceDatabase(root, clock);
  tokens = new AgentTokens(db, clock);
  ran = [];
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

type Options = Parameters<typeof openAgentInbox>[0];
function open(
  check: () => void,
  given: Partial<Pick<Options, "renderer" | "attachments">> = {},
  hold: (room: Room) => void = () => {},
) {
  const inbox = openAgentInbox({
    routes: [...OPEN, ...CLOSED].map((operation) => {
      const [method = "", path = ""] = operation.split(" ");
      return {
        method,
        path,
        handler: () => {
          ran.push(operation);
          return Response.json({ data: null });
        },
      };
    }),
    store: asBody<Options["store"]>({
      body: () => ({ text_body: "words", html_body: "<p>words</p>" }),
    }),
    renderer: { readable: () => Promise.resolve("words") },
    attachments: gate(Number.MAX_SAFE_INTEGER),
    ...given,
    grant: (live) => {
      live();
      return asBody<ReturnType<Options["grant"]>>({
        revision: "1",
        reads: { message: () => ({}) },
        revalidate: live,
      });
    },
  });
  const context = asBody<RequestContext>({ request: new Request("http://instance.test/") });
  return inbox(context, check, hold);
}

const gate = (maxBytes: number) =>
  createByteGate({ clock: new TestClock(), maxBytes, maxHolders: 8, waitMs: 1000 });
function laptop() {
  const { token, uuid: id } = tokens.create("Laptop");
  const headers = { Authorization: `Bearer ${token}` };
  const check = tokens.authorize(new Request("http://instance.test/", { headers }));
  return { check, revoke: () => tokens.revoke(id) };
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => (error instanceof HttpError ? error.status : error),
  );

test("only the listed operations run: none that sends, deletes mail or manages the inbox", async () => {
  const inbox = open(() => {});
  for (const operation of [...OPEN, ...CLOSED]) {
    await inbox.read(asBody<AgentOperation>(operation), { uuid }).catch(() => null);
  }
  expect(ran).toEqual(OPEN);
});

test("mail cannot be moved to a folder that empties itself", async () => {
  const inbox = open(() => {});
  for (const folder of ["trash", "spam", "Trash", null, ["trash"]]) {
    const body = { uuids: [uuid], folder };
    expect(await refusal(inbox.read("PATCH /threads", { body }))).toBe(403);
  }
  expect(ran).toEqual([]);
  await inbox.read("PATCH /threads", { body: { uuids: [uuid], folder: "archive" } });
  expect(ran).toEqual(["PATCH /threads"]);
});

test("a token revoked while its request runs stops the next operation", async () => {
  const { check, revoke } = laptop();
  const inbox = open(check);
  await inbox.read("GET /mailboxes");
  revoke();
  expect(await refusal(inbox.read("GET /mailboxes"))).toBe(401);
  expect(await refusal(inbox.text(uuid))).toBe(401);
  expect(ran).toEqual(["GET /mailboxes"]);
});

test("a token revoked while a message waits for the renderer gives no words", async () => {
  const { check, revoke } = laptop();
  const turn = Promise.withResolvers<void>();
  let loaded = false;
  const inbox = open(check, {
    renderer: {
      async readable(load) {
        await turn.promise;
        const html = load();
        loaded = true;
        return html;
      },
    },
  });
  const reading = refusal(inbox.text(uuid));
  revoke();
  turn.resolve();
  expect(await reading).toBe(401);
  expect(loaded).toBe(false);
});

test("an attachment waits for room, which its answer keeps, and its token is checked after", async () => {
  const { check, revoke } = laptop();
  const attachments = gate(1000);
  const rooms: Array<Room> = [];
  const inbox = open(check, { attachments }, (room) => void rooms.push(room));
  await inbox.file(uuid, 150);
  expect(attachments.stats()).toEqual({ bytes: 750, holders: 1, waiting: 0 });
  const second = inbox.file(uuid, 100);
  expect(attachments.stats().waiting).toBe(1);
  expect(ran).toEqual(["GET /attachments/:uuid"]);
  rooms[0]!.release();
  await second;
  expect(ran).toHaveLength(2);

  const late = refusal(inbox.file(uuid, 150));
  expect(attachments.stats().waiting).toBe(1);
  revoke();
  rooms.forEach((room) => room.release());
  expect(await late).toBe(401);
  expect(ran).toHaveLength(2);
});

test("an attachment with no room in time is refused before it is read", async () => {
  const inbox = open(() => {}, { attachments: gate(1000) });
  expect(await refusal(inbox.file(uuid, 201))).toBe(429);
  expect(ran).toEqual([]);
});
