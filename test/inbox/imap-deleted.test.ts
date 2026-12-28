import { expect, test } from "bun:test";
import { fixture, host, password, mail, base, box } from "@/test/inbox/imap-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { readJson } from "@/test/read-body";
import { waitWall } from "@/test/wait";

const api = "/api/instance/inbox/projects/main/";
test("files and IMAP recognize one another's messages and permanent deletions after restart", async () => {
  const f = await fixture();
  const server = await imapServer(f.directory, {
    INBOX: {
      flag: "",
      count: 2,
      message: (uid) => mail(uid + 1, "Received: by relay.example.test\r\n"),
    },
  });
  try {
    await f.allow();
    expect((await f.eml(mail(2))).status).toBe(200);
    expect(await f.cli(server.port)).toContain("1 imported, 1 duplicates");
    await f.restart(true);
    const retry = await readJson<{ data: { duplicate: boolean; thread: string } }>(
      await f.eml(mail(3)),
    );
    expect(retry.data.duplicate).toBe(true);
    const uuids = [retry.data.thread];
    expect((await f.call("PATCH", api + "threads", { uuids, folder: "trash" })).status).toBe(200);
    expect((await f.call("DELETE", api + "threads", { uuids })).status).toBe(200);
    expect((await f.eml(mail(3, "X-Transport: different\r\n"))).status).toBe(409);
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
});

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
    expect(result).toContain(
      "3 of the duplicates were left out because you deleted them here for good.",
    );
    const downloads = server.state.fetched.length;
    expect(await f.cli(server.port)).toContain("0 imported, 4 duplicates");
    expect(server.state.fetched).toHaveLength(downloads);
    const moved = await imapServer(f.directory, { Archive: box(1) });
    try {
      expect(await f.cli(moved.port)).toContain(
        "1 duplicate was left out because you deleted it here for good.",
      );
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
});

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
    expect((await f.eml(mail(4))).status).toBe(429);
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
});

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
});

async function deleteSeed(f: Awaited<ReturnType<typeof fixture>>) {
  const list = await readJson<{ data: { threads: Array<{ uuid: string }> } }>(
    await f.call("GET", api + "threads"),
  );
  const uuids = [list.data.threads[0]!.uuid];
  expect((await f.call("PATCH", api + "threads", { uuids, folder: "trash" })).status).toBe(200);
  expect((await f.call("DELETE", api + "threads", { uuids })).status).toBe(200);
}

test("Gmail counts a permanent deletion once across Inbox and All Mail", async () => {
  const f = await fixture();
  const copy = { ...box(1), metadata: () => " X-GM-MSGID 17000000000000000001" };
  const server = await imapServer(f.directory, {
    INBOX: copy,
    Everything: { ...copy, flag: String.raw`\All` },
  });
  server.state.gmail = true;
  try {
    await f.allow();
    await deleteSeed(f);
    const output = await f.cli(server.port);
    expect(server.state.fetched).toEqual([1]);
    expect(output).toContain("0 imported, 2 duplicates, 0 failed");
    expect(output).toContain("1 duplicate was left out because you deleted it here for good.");
  } finally {
    server.close();
    await f.stop();
    await f.cleanup();
  }
});

for (const stop of ["cancel", "crash"]) {
  test("deleted downloads stay counted through " + stop + " and resume", async () => {
    const f = await fixture();
    const server = await imapServer(f.directory, { INBOX: { ...box(1), count: 3 } });
    try {
      await f.allow();
      await deleteSeed(f);
      server.state.hold = 3;
      const job = await f.job("POST", "imap", {
        host,
        port: server.port,
        mailbox: f.mailbox,
        username: "test",
        password,
      });
      await waitWall(() => server.state.fetched.includes(3));
      if (stop === "cancel") {
        await f.job("DELETE", "jobs/" + job.uuid);
      } else {
        await f.restart();
      }
      const ended = await f.status(job.uuid);
      expect(ended.status).toBe(stop === "cancel" ? "cancelled" : "failed");
      expect(ended.duplicates).toBe(2);
      expect(ended.folders[0]?.processed).toBe(2);
      expect(ended.notice).toContain(
        "2 of the duplicates were left out because you deleted them here for good.",
      );
      server.state.hold = 0;
      const resumed = await f.cli(server.port);
      expect(resumed).toContain("0 imported, 3 duplicates, 0 failed");
      expect(resumed).toContain("1 duplicate was left out because you deleted it here for good.");
      expect(server.state.fetched).toEqual([1, 2, 3, 3]);
    } finally {
      server.close();
      await f.stop();
      await f.cleanup();
    }
  });
}
