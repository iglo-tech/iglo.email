import { expect, test } from "bun:test";
import type { ThreadPage } from "@/inbox/types";
import { fixture } from "@/test/inbox/imap-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { mail } from "@/test/inbox/mail";
import { readJson } from "@/test/read-body";

test("IMAP Sent and Archive match equivalent From domains before paging, on both mounts", async () => {
  const f = await fixture();
  const senders = [
    "konto@bücher.example",
    "konto@eu.bücher.example",
    "konto@xn--bcher-kva.example",
    "konto+vip@bücher.example",
    "konto@bu\u0308cher.example",
    "konto@bucher.example",
  ];
  const server = await imapServer(f.directory, {
    Sent: {
      flag: String.raw`\Sent`,
      count: senders.length,
      message: (uid) =>
        Buffer.from(
          mail({ id: `sent-${uid}@example.org`, from: senders[uid - 1]!, subject: `Order ${uid}` }),
        ),
    },
  });
  const app = "/api/instance/inbox/projects/main";
  try {
    await f.allow();
    const saved = await f.call("PUT", app + "/mailboxes/" + f.mailbox, {
      aliases: [{ address: "konto@bücher.example", display_name: "Orders" }],
    });
    expect(saved.status).toBe(200);
    expect(await f.cli(server.port)).toContain("6 imported");
    await f.restart(true);
    for (const mount of ["/api/inbox", app]) {
      for (const view of ["sent", "archive"]) {
        const page = async (identity?: string, before?: string) => {
          const query = new URLSearchParams({ mailbox: f.mailbox, view });
          if (identity) {
            query.set("identity", identity);
            query.set("limit", "2");
          }
          if (before) {
            query.set("before", before);
          }
          const path = `${mount}/threads?${query}`;
          const response = await (mount === app ? f.call("GET", path) : f.api(path));
          expect(response.status, path).toBe(200);
          return (await readJson<{ data: ThreadPage }>(response)).data;
        };
        const all = await page();
        expect(all.threads.map((t) => t.participants[0]?.address)).toEqual(senders.toReversed());
        for (const domain of ["bücher.example", "xn--bcher-kva.example"]) {
          for (const local of ["konto", ""]) {
            const identity = local + "@" + domain;
            const first = await page(identity);
            expect(
              first.threads.map((t) => t.subject),
              identity,
            ).toEqual(["Order 5", local ? "Order 3" : "Order 4"]);
            expect(first.next).toBeTruthy();
            const last = await page(identity, first.next!);
            expect(last.threads.map((t) => t.subject)).toEqual(
              local ? ["Order 1"] : ["Order 3", "Order 1"],
            );
            expect(last.next).toBeNull();
          }
        }
        for (const [identity, subject] of [
          ["konto+vip@xn--bcher-kva.example", "Order 4"],
          ["@eu.xn--bcher-kva.example", "Order 2"],
          ["@bucher.example", "Order 6"],
        ] as const) {
          expect((await page(identity)).threads.map((t) => t.subject)).toEqual([subject]);
        }
      }
    }
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
});
