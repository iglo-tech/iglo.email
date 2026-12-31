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
import { openInstanceDatabase } from "@/projects/instance";
import type { RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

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

function open(check: () => void) {
  type Options = Parameters<typeof openAgentInbox>[0];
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
    grant: (live) => {
      live();
      return asBody<ReturnType<Options["grant"]>>({
        revision: "1",
        reads: { message: () => ({}) },
        revalidate: live,
      });
    },
  });
  return inbox(asBody<RequestContext>({ request: new Request("http://instance.test/") }), check);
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
  const { token, uuid: id } = tokens.create("Laptop");
  const headers = { Authorization: `Bearer ${token}` };
  const inbox = open(tokens.authorize(new Request("http://instance.test/", { headers })));
  await inbox.read("GET /mailboxes");
  tokens.revoke(id);
  expect(await refusal(inbox.read("GET /mailboxes"))).toBe(401);
  expect(await refusal(inbox.text(uuid))).toBe(401);
  expect(ran).toEqual(["GET /mailboxes"]);
});
