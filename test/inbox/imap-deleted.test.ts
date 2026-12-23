import { expect, test } from "bun:test";
import { fixture, host, password, mail, base, box } from "@/test/inbox/imap-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { readJson } from "@/test/read-body";
import { waitWall } from "@/test/wait";

const api = "/api/instance/inbox/projects/main/";
test("a new UIDVALIDITY keeps deleted incoming and sent copies out, including transport variants", async () => {
  const f = await fixture();
  const inbox = {
    flag: "",
    count: 1,
    message: () => mail(1, "Received: by relay.example.com\r\n"),
  };
  const server = await imapServer(f.directory, {
    INBOX: inbox,
    Sent: {
      flag: String.raw`\Sent`,
      count: 1,
      message: () => Buffer.from("From: team@example.com\r\nSubject: Sent without ID\r\n\r\nBody"),
    },
  });
  try {
    await f.allow();
    expect(await f.cli(server.port)).toContain("1 imported, 1 duplicates");
    const uuids = [];
    for (const view of ["inbox", "sent"]) {
      const list = await readJson<{ data: { threads: Array<{ uuid: string }> } }>(
        await f.call("GET", api + "threads?view=" + view),
      );
      uuids.push(list.data.threads[0]!.uuid);
    }
    expect((await f.call("PATCH", api + "threads", { uuids, folder: "trash" })).status).toBe(200);
    expect((await f.call("DELETE", api + "threads", { uuids })).status).toBe(200);
    server.state.validity++;
    inbox.count = 3;
    inbox.message = (uid = 1) =>
      uid === 1
        ? mail(1)
        : uid === 2
          ? mail(1, "X-Transport: other\r\n")
          : Buffer.concat([mail(1), Buffer.from(" changed")]);
    const result = await f.cli(server.port);
    expect(result).toContain("1 imported, 3 duplicates, 0 failed");
    expect(result).toContain("3 deleted here");
    const downloads = server.state.fetched.length;
    expect(await f.cli(server.port)).toContain("0 imported, 4 duplicates");
    expect(server.state.fetched).toHaveLength(downloads);
    const moved = await imapServer(f.directory, { Archive: box(1) });
    try {
      expect(await f.cli(moved.port)).toContain("1 deleted here");
      const added = await f.call("POST", api + "mailboxes", { address: "second@example.com" });
      expect(added.status).toBe(200);
      expect(await f.cli(moved.port, "second@example.com")).toContain("1 imported");
    } finally {
      moved.close();
    }
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("CLI resolves aliases and explains a running job", async () => {
  const f = await fixture();
  const server = await imapServer(f.directory, { INBOX: box(3) });
  try {
    await f.allow();
    expect(
      (
        await f.call("PUT", api + "mailboxes/" + f.mailbox, {
          aliases: [{ address: "alias@example.com", display_name: "Alias" }],
        })
      ).status,
    ).toBe(200);
    server.state.hold = 1;
    const job = await f.job("POST", "imap", {
      host,
      port: server.port,
      mailbox: f.mailbox,
      username: "test",
      password,
    });
    await waitWall(() => server.state.fetched.length > 0);
    const conflict = await f.cli(server.port, "ALIAS@example.com", undefined, 1);
    expect(conflict).toContain("already running");
    expect(conflict).toContain("/api/inbox/import/jobs");
    await f.job("DELETE", "jobs/" + job.uuid);
    server.state.hold = 0;
    expect(await f.cli(server.port, "ALIAS@example.com")).toContain("1 imported");
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
}, 60_000);

test("host and port must be separate in the API and CLI", async () => {
  const f = await fixture();
  try {
    const combined = "imap.example.com:993";
    const response = await f.call("POST", base + "imap", {
      host: combined,
      mailbox: f.mailbox,
      username: "test",
      password,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("port separately");
    expect(await f.cli(993, undefined, undefined, 1, undefined, combined)).toContain("--port");
  } finally {
    await f.stop();
    await f.cleanup();
  }
}, 30_000);
