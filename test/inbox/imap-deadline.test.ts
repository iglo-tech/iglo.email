import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase } from "@/db/connection";
import { productionMigrations, runMigrations } from "@/db/migrations";
import { InboxStore } from "@/inbox/store";
import { importImap, ImportDownloads } from "@/inbox/imap-import";
import { TestClock } from "@/test/server/fixture";
import { certificate, imapServer } from "@/test/inbox/imap-server";
import { waitWall } from "@/test/wait";

test("source inactivity frees the next project without cancellation and does not interrupt a progressing literal", async () => {
  const root = mkdtempSync(join(tmpdir(), "imap-turn-"));
  const ca = certificate(root).cert;
  const downloads = new ImportDownloads();
  const projects = await Promise.all(
    [0, 1, 2].map(async (id) => {
      const clock = new TestClock();
      const dir = join(root, String(id));
      const db = openDatabase(dir);
      runMigrations(db, dir, clock, productionMigrations);
      const mailbox = new InboxStore(db, dir, clock).saveMailbox({
        address: "team@example.com",
      }).uuid;
      const server = await imapServer(root, {
        INBOX: { flag: "", count: 1, message: () => Buffer.from("source") },
      });
      const { state } = server;
      if (id < 2) {
        state.hold = 1;
      }
      state.partial = id === 1;
      let delivered = 0;
      const run = () =>
        importImap(
          {
            mailbox,
            host: "127.0.0.1",
            username: "test",
            password: "fixture-secret",
            port: server.port,
          },
          {
            db,
            ca,
            downloads,
            clock,
            signal: new AbortController().signal,
            blockPrivate: () => false,
            save() {},
            async deliver() {
              delivered++;
              return { duplicate: false, message: "message", thread: "thread", push: null };
            },
          },
        );
      return {
        server,
        state,
        db,
        clock,
        run,
        get delivered() {
          return delivered;
        },
      };
    }),
  );
  try {
    const [first, slow, next] = [projects[0]!, projects[1]!, projects[2]!] as const;
    const a = first.run(),
      b = slow.run();
    await waitWall(() => first.state.fetched.length === 1 && slow.state.fetched.length === 1);
    const c = next.run();
    await waitWall(() => next.state.examined.length === 1);
    slow.clock.advance(30_000);
    first.clock.advance(29_999);
    expect(next.state.fetched).toEqual([]);
    first.clock.advance(1);
    await waitWall(() => next.delivered === 1);
    expect(await c).toBe("");
    expect(slow.state.closed).toBe(0);
    first.state.hold = 0;
    slow.state.hold = 0;
    first.clock.advance(1000);
    await waitWall(() => first.delivered === 1);
    expect(await a).toBe("");
    slow.clock.advance(30_000);
    await waitWall(() => slow.state.closed === 1 && slow.clock.sleeping === 1);
    slow.clock.advance(1000);
    await waitWall(() => slow.delivered === 1);
    expect(await b).toBe("");
    expect(slow.state.connections).toBe(2);
  } finally {
    for (const project of projects) {
      project.server.close();
      project.db.close();
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
