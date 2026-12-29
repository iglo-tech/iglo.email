import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must } from "@/invariant";
import { SHARED_INBOX_EXCLUSIONS } from "@/mcp/coverage";
import { openInstanceDatabase } from "@/projects/instance";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { createInstanceSettings } from "@/settings/instance";
import { validate } from "@/test/openapi/schema";
import type { Document } from "@/test/openapi/schema";
import {
  openLifecycle,
  PRIMARY,
  projectCall,
  projectSession,
} from "@/test/projects/lifecycle-fixture";
import { asBody } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";

test("the published project contract follows the activated Inbox, including a primary added later", async () => {
  const clock = new TestClock();
  const dataDir = await mkdtemp(join(tmpdir(), "shared-contract-"));
  try {
    const db = openInstanceDatabase(dataDir, clock);
    try {
      db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
      const now = clock.now().toISOString();
      placeRestoreHold(db, now);
      releaseRestoreHold(db, must(holdRecord(db), "hold"), now);
      const settings = createInstanceSettings(db, clock);
      settings.update((current) => ({ ...current, "inbox.enabled": true }));
      settings.close();
    } finally {
      db.close();
    }
    const f = await openLifecycle(clock, {
      dataDir,
      transports: { inboxEndpoint: "http://127.0.0.1:0" },
    });
    try {
      const owner = async <T>(path: string, method = "GET", body?: unknown) => {
        const response = await f.call(method, "/api/instance/" + path, body);
        const text = await response.text();
        expect(response.status, text).toBe(200);
        return asBody<{ data: T }>(JSON.parse(text)).data;
      };
      const { revision } = await owner<{ revision: string }>("inbox/scope");
      const from = "sales@inbox.test";
      const { uuid: mailbox } = await owner<{ uuid: string }>(
        "inbox/mailboxes?revision=" + revision,
        "POST",
        { address: from },
      );
      await owner("projects", "POST", {
        slug: "main",
        name: "Main",
        primary: true,
        hostname: PRIMARY,
      });
      const map = await owner<{
        revision: number;
        projects: Array<{ id: string }>;
        staged: boolean;
      }>("domain-mappings");
      expect(map.staged).toBe(false);
      const project_id = must(map.projects[0], "project").id;
      await owner("domain-mappings", "PUT", {
        revision: map.revision,
        mappings: [{ domain: "inbox.test", project_id }],
      });
      const session = await projectSession(f, PRIMARY);
      const ask = async (method: string, path: string, body?: unknown, expected = 200) => {
        const result = await projectCall(f, PRIMARY, session, method, "/api/" + path, body);
        expect(result.status, result.text).toBe(expected);
        return asBody<Record<string, any>>(JSON.parse(result.text));
      };
      const doc = asBody<Document>(await ask("GET", "openapi.json"));
      expect(Buffer.byteLength(JSON.stringify(doc))).toBeLessThan(384 * 1024);
      const actual = must(f.instance.primaryRouter(), "router")
        .list()
        .filter(({ path }) => path.startsWith("/api/inbox/"))
        .map(({ method, path }) => method + " " + path)
        .sort();
      const documented = Object.entries(doc.paths)
        .filter(([path]) => path.startsWith("/api/inbox/"))
        .flatMap(([path, item]) =>
          Object.keys(item).map(
            (method) => method.toUpperCase() + " " + path.replaceAll(/\{(\w+)\}/g, ":$1"),
          ),
        )
        .sort();
      expect(documented).toEqual(actual);
      expect(Object.keys(doc.paths).some((path) => path.startsWith("/api/instance/"))).toBe(false);
      const rpc = (method: string, params = {}) =>
        ask("POST", "mcp", { jsonrpc: "2.0", id: 1, method, params });
      const tools = asBody<Array<{ name: string }>>((await rpc("tools/list")).result.tools);
      expect(tools.length).toBeGreaterThan(0);
      for (const id of Object.keys(SHARED_INBOX_EXCLUSIONS)) {
        const name = id.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
        expect(tools.some((t) => t.name === name)).toBe(false);
        expect((await rpc("tools/call", { name, arguments: {} })).error.message).toBe(
          "Unknown tool: " + name,
        );
      }
      const checked = async (method: string, path: string, body?: unknown) => {
        const route = "/api/inbox/" + path.split("?")[0]!.replaceAll(/[0-9a-f-]{36}/g, "{uuid}");
        const op = doc.paths[route]![method.toLowerCase()];
        const result = await ask(method, "inbox/" + path, body);
        expect(validate(doc, op.responses[200].content["application/json"].schema, result)).toEqual(
          [],
        );
        return asBody<Record<string, any>>(result.data);
      };
      for (const path of ["mailboxes", "mailboxes/{uuid}"]) {
        expect(Object.keys(doc.paths["/api/inbox/" + path] ?? {})).toEqual(
          path === "mailboxes" ? ["get"] : [],
        );
      }
      const scope = await checked("GET", "scope");
      expect(scope.scope).toEqual({ kind: "project", id: project_id });
      expect((await checked("GET", "mailboxes"))[0].uuid).toBe(mailbox);
      const draft = {
        mailbox,
        from,
        to: [],
        cc: [],
        bcc: [],
        subject: "Contract",
        html: "<p>Hello</p>",
      };
      await ask("POST", "inbox/drafts", draft, 409);
      const saved = await checked("POST", "drafts?revision=" + scope.revision, draft);
      const page = await checked("GET", "threads?domain=inbox.test&view=drafts");
      expect(page.threads[0].uuid).toBe(saved.thread_uuid);
      await checked("GET", "threads/" + saved.thread_uuid);
      await checked("GET", "messages/" + saved.uuid);
      await checked("GET", "unread");
      await checked("GET", "import/jobs");
      await ask("GET", "inbox/import/jobs?revision=stale", undefined, 409);
      await ask("GET", "inbox/scope?revision=stale", undefined, 409);
      await ask(
        "PATCH",
        "inbox/threads?revision=" + page.revision,
        { uuids: [saved.thread_uuid], starred: true },
        409,
      );
      await checked(
        "PATCH",
        "threads?view=drafts&revision=" + page.revision + "&version=" + page.version,
        { uuids: [saved.thread_uuid], starred: true },
      );
      await ask(
        "POST",
        "inbox/import/imap?revision=" + page.revision,
        { mailbox, host: "imap.example.test", username: "synthetic", password: "fixture" },
        403,
      );
    } finally {
      await f.close();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
