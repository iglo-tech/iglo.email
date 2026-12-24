import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { fixture, message, minute, other, team, unknown, unrouted } from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";

// What hangs or spins is ended by the fixture's watch.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f?.close());

const unread = (slug: string) =>
  f.live.instance
    .inboxes()
    .find((p) => p.slug === slug)
    ?.unread(0).unread;

test("a new alias at startup does not resurrect a copy deleted from the mailbox already served", async () => {
  f.s3.put("alias");
  expect(await f.notify("alias", [team, unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  await f.restart();
  expect(f.s3.calls.filter((c) => c === "GET inbound/alias")).toHaveLength(1);
  const main = f.project();
  const thread = main.unread(1).threads[0]!;
  main.patch({ uuids: [thread.uuid], folder: "trash" });
  await main.deleteThreads([thread.uuid]);
  main.saveMailbox(
    { aliases: [{ address: unknown, display_name: "New" }] },
    main.mailboxes()[0]!.uuid,
  );
  main.db.close();
  await f.restart();
  await f.wait(() => !f.s3.has("alias"));
  expect(unread("main")).toBe(0);
  expect(await f.list()).toEqual([]);
});

const digest = (address: string) => Bun.SHA256.hash(address, "hex");

test("a mailbox saved between the first lookup and the unrouted commit gets its copy", async () => {
  // The mailbox gets its address as main commits the first copy, which is after that lookup.
  const saved = "saved@example.org";
  const main = f.project();
  main.saveMailbox({ address: saved });
  main.db.exec(`CREATE TRIGGER save_mailbox AFTER INSERT ON inbox_messages BEGIN
    UPDATE inbox_mailboxes SET address='${unknown}' WHERE address='${saved}';
    UPDATE inbox_addresses SET address='${unknown}' WHERE address='${saved}';
    UPDATE inbox_address_changes SET digest='${digest(unknown)}' WHERE digest='${digest(saved)}';
  END`);
  main.db.close();
  f.s3.put("race");
  expect(await f.notify("race", [unknown, team, other])).toBe(200);
  await f.wait(() => !f.s3.has("race"));
  expect(unread("main")).toBe(2);
  expect(unread("alpha")).toBe(1);
});

test("an alias moving to another project during a grouped delivery needs approval for its copy", async () => {
  const alpha = f.project("alpha");
  const main = f.project();
  const db = f.instanceDb();
  try {
    // Drop the second recipient onto main's catch-all as alpha commits its copy.
    alpha.db.exec(`CREATE TRIGGER release_alias AFTER INSERT ON inbox_messages BEGIN
      DELETE FROM inbox_addresses WHERE address='alias@example.com';
      UPDATE inbox_address_changes SET assigned_at=NULL,released_at='${f.clock.now().toISOString()}'
      WHERE digest='${Bun.SHA256.hash("alias@example.com", "hex")}';
    END`);
    db.exec(`CREATE TABLE receipt_writes(id INTEGER);
      CREATE TRIGGER count_writes AFTER UPDATE OF recipients_json ON inbox_intake
      WHEN NEW.state IN ('pending','delivered')
      BEGIN INSERT INTO receipt_writes VALUES(NEW.id); END`);
    f.s3.put("transfer");
    expect(await f.notify("transfer", [other, "alias@example.com"])).toBe(200);
    await f.wait(async () => (await f.list()).length === 1 || !f.s3.has("transfer"));
    const [row] = await f.list();
    expect(row?.reason).toContain("ownership may have changed");
    expect(main.unread(0).unread).toBe(0);
    expect(await (await f.call("POST", unrouted + "/" + row!.id)).json()).toEqual({
      data: { delivered: true },
    });
    for (const [store, address] of [
      [alpha, other],
      [main, "alias@example.com"],
    ] as const) {
      const inbox = store.unread(1);
      expect(inbox.unread).toBe(1);
      expect(store.thread(inbox.threads[0]!.uuid)?.messages.map((m) => m.delivered_to)).toEqual([
        address,
      ]);
    }
    expect(db.query("SELECT count(*) n FROM receipt_writes").get()).toEqual({ n: 2n });
    expect(f.s3.calls.filter((c) => c === "DELETE inbound/transfer")).toHaveLength(1);
  } finally {
    db.close();
    main.db.close();
    alpha.db.close();
  }
});

test("a late envelope after a sweep recovers Bcc, and the same envelope cannot deliver twice", async () => {
  f.s3.put(
    "bcc",
    "From: Sender <sender@example.org>\r\nTo: undisclosed-recipients:;\r\nSubject: Private\r\n\r\nBody",
    80,
  );
  f.clock.advance(6 * minute);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients).toEqual([]);
  expect(await f.notify("bcc", [other])).toBe(200);
  await f.wait(() => !f.s3.has("bcc"));
  expect(await f.notify("bcc", [other])).toBe(200);
  expect(unread("alpha")).toBe(1);
  expect(await f.list()).toEqual([]);
});

test("the first sweep leaves 69-minute mail to SNS and the next sweep takes it", async () => {
  f.s3.put("early", message("early"), 69);
  f.s3.put("older", message("older"), 71);
  await f.restart();
  await f.wait(() => !f.s3.has("older"));
  expect(f.s3.calls).not.toContain("GET inbound/early");
  expect(f.s3.has("early")).toBe(true);
  f.clock.advance(6 * minute);
  await f.wait(() => !f.s3.has("early"));
});

test("an address, alias or catch-all with an international domain matches either spelling", async () => {
  const main = f.project();
  main.saveMailbox({
    address: "info@bücher.example",
    aliases: [{ address: "alias@bücher.example", display_name: "Alias" }],
    catch_all_domain: "bücher.example",
  });
  main.db.close();
  for (const [id, to] of [
    ["one", "info@xn--bcher-kva.example"],
    ["two", "alias+tag@xn--bcher-kva.example"],
    ["three", "catch@xn--bcher-kva.example"],
    ["four", "info@bücher.example"],
  ] as const) {
    f.s3.put(id);
    expect(await f.notify(id, [to])).toBe(200);
  }
  await f.wait(() => !f.s3.objects.size);
  expect(unread("main")).toBe(4);
  const saved = f.project();
  const addresses = saved
    .unread(4)
    .threads.map((t) => saved.thread(t.uuid)?.messages[0]?.delivered_to);
  expect(addresses).toContain("alias@xn--bcher-kva.example");
  saved.db.close();
});

test("quoted senders, comments and ambiguous results cannot supply a passing verdict", async () => {
  const received =
    "Received: from sender.example.org by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc for team@example.com; Fri, 2 Jan 2026 01:00:00 +0000\r\n";
  const auth =
    received +
    "X-SES-Spam-Verdict: PASS\r\nX-SES-Virus-Verdict: PASS\r\nAuthentication-Results: amazonses.com; ";
  for (const [id, results] of Object.entries({
    spoof: 'spf=fail smtp.mailfrom="a; dmarc=pass"@example.org; dmarc=fail (p=reject)',
    comment: "spf=fail (nested (failure; dkim=pass)); dmarc=fail (p=none)",
    ambiguous: "dmarc=pass; dmarc=fail (p=none)",
    dkim: "dkim=pass; dkim=fail",
  })) {
    f.s3.put(id, message(id, auth + results + "\r\n"), 80);
  }
  f.s3.put(
    "bare",
    message("bare", received + "Authentication-Results: amazonses.com; spf=pass\r\n"),
    80,
  );
  f.s3.put(
    "outside",
    message(
      "outside",
      received + "X-SES-RECEIPT: example\r\nAuthentication-Results: amazonses.com; dmarc=pass\r\n",
    ),
    80,
  );
  await f.restart();
  await f.wait(() => f.s3.objects.size === 0);
  const main = f.project();
  expect(main.threads({ view: "spam" }).threads.map((t) => t.subject)).toEqual(["Private spoof"]);
  expect(
    Object.fromEntries(
      main
        .unread(10)
        .threads.map((t) => [t.subject, main.thread(t.uuid)?.messages[0]?.sender_check]),
    ),
  ).toEqual({
    "Private dkim": "verified",
    "Private ambiguous": "unverified",
    "Private comment": "unverified",
    "Private outside": "unchecked",
    "Private bare": "unchecked",
  });
  main.db.close();
});

test("live mail takes the next turn ahead of a backlog of address rechecks", async () => {
  for (const id of ["first", "second"]) {
    f.s3.put(id);
    expect(await f.notify(id, [unknown])).toBe(200);
  }
  await f.wait(async () => (await f.list()).length === 2);
  f.s3.calls.length = 0;
  f.s3.errors.set("GET inbound/first", "stall");
  await f.restart(() => {
    const main = f.project();
    main.saveMailbox({ address: unknown });
    main.db.close();
  });
  await f.wait(() => f.s3.calls.includes("GET inbound/first"));
  f.s3.put("live");
  expect(await f.notify("live")).toBe(200);
  f.clock.advance(30_001);
  await f.wait(() => !f.s3.has("second"));
  expect(f.s3.calls.filter((c) => c.startsWith("GET"))).toEqual([
    "GET inbound/first",
    "GET inbound/live",
    "GET inbound/second",
  ]);
});

test("a notice during a swept GET supersedes the sweep before it can delete a Bcc copy", async () => {
  f.s3.put("inflight", message("inflight"), 80);
  const get = "GET inbound/inflight";
  f.s3.errors.set(get, "stall");
  await f.restart();
  await f.wait(() => f.s3.calls.includes(get));
  expect(await f.notify("inflight", [team, other])).toBe(200);
  f.s3.release(get);
  await f.wait(() => !f.s3.has("inflight"));
  expect(unread("main")).toBe(1);
  expect(unread("alpha")).toBe(1);
});

test("an encryption warning revokes an in-flight SNS claim even when the source is unchanged", async () => {
  const get = "GET inbound/revoked";
  f.s3.put("revoked");
  f.s3.errors.set(get, "stall");
  expect(await f.notify("revoked")).toBe(200);
  await f.wait(() => f.s3.calls.includes(get));
  expect(
    await f.notify("revoked", [team], {
      action: {
        type: "S3",
        bucketName: "example-mail",
        objectKey: "inbound/revoked",
        kmsKeyArn: "arn:aws:kms:eu-west-1:123456789012:alias/example",
      },
    }),
  ).toBe(200);
  f.s3.release(get);
  f.s3.put("next");
  expect(await f.notify("next", [other])).toBe(200);
  await f.wait(() => !f.s3.has("next"));
  expect(f.s3.has("revoked")).toBe(true);
  expect(unread("main")).toBe(0);
});

test("a signed envelope replaces an unserved SES trace recipient", async () => {
  const trace =
    "Received: from sender.example.org by inbound-smtp.eu-west-1.amazonaws.com with SMTP id merged for new@example.org; Fri, 2 Jan 2026 01:00:00 +0000\r\n";
  f.s3.put("merged", message("merged", trace), 80);
  await f.restart();
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect(await f.notify("merged", [other])).toBe(200);
  await f.wait(() => !f.s3.has("merged"));
  expect(await f.list()).toEqual([]);
  expect(unread("main")).toBe(1);
  expect(unread("alpha")).toBe(1);
});

function received(address: string) {
  return `Received: from sender.example.org by inbound-smtp.eu-west-1.amazonaws.com with SMTP id abc for <${address}>; Fri, 2 Jan 2026 01:00:00 +0000\r\n`;
}

for (const source of ["sns", "trace", "visible", "trace and visible"]) {
  test(source + " routes each quoted recipient to one project", async () => {
    const cases = [
      ["plain", '"help"', "alpha"],
      ["tag", '"help+tag"', "alpha"],
      ["escape", String.raw`"he\lp"`, "alpha"],
      ["space", '" help"', "main"],
      ["empty", '""', "main"],
      ["at", '"a@b"', "main"],
      ["special", '"help+tag@outside.example"', "main"],
    ] as const;
    for (const [id, local] of cases) {
      const address = local + "@example.com";
      const trace = source.startsWith("trace") ? received(address) : "";
      const to = source.endsWith("visible") ? address : "undisclosed-recipients:;";
      f.s3.put(
        id,
        message(id, trace).replace("Team <" + team + ">", to),
        source === "sns" ? 0 : 80,
      );
      if (source === "sns") {
        expect(await f.notify(id, [address])).toBe(200);
      }
    }
    if (source !== "sns") {
      await f.restart();
    }
    let remaining = f.s3.objects.size;
    while (remaining > 0) {
      await f.wait(() => f.s3.objects.size < remaining);
      remaining = f.s3.objects.size;
    }
    for (const slug of ["main", "alpha"]) {
      const store = f.project(slug);
      try {
        const delivered = store
          .unread(cases.length)
          .threads.flatMap((thread) =>
            store.thread(thread.uuid)!.messages.map((m) => [m.subject, m.delivered_to]),
          );
        const expected = cases.flatMap(([id, local, owner]) =>
          owner === slug
            ? [["Private " + id, owner === "alpha" ? other : local + "@example.com"]]
            : [],
        );
        expect(delivered).toHaveLength(expected.length);
        expect(delivered).toEqual(expect.arrayContaining(expected));
      } finally {
        store.db.close();
      }
    }
  });
}

test("a late receipt cannot reroute a served alias to another project's catch-all", async () => {
  const alias = "alias@example.com";
  const tagged = "alias+tag@example.com";
  f.s3.put(
    "moved",
    message("moved", received(unknown) + "Cc: " + tagged + "\r\n").replace(team, alias),
    80,
  );
  await f.restart();
  await f.wait(async () => (await f.list()).length === 1);
  expect(unread("alpha")).toBe(1);
  await f.restart(() => {
    const alpha = f.project("alpha");
    alpha.saveMailbox({ aliases: [] }, alpha.mailboxes()[0]!.uuid);
    alpha.db.close();
  });
  expect(await f.notify("moved", [alias.toUpperCase(), tagged, unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients).toEqual([unknown]);
  expect(unread("main")).toBe(0);
  expect(unread("alpha")).toBe(1);
  expect(f.s3.has("moved")).toBe(true);
});

test("sweep routing sees recipients beyond the display list and header limits", async () => {
  const external = Array.from({ length: 250 }, (_, i) => `user${i}@example.net`).join(",\r\n ");
  f.s3.put(
    "long-list",
    message("long-list", received(team)).replace(
      "Team <" + team + ">",
      external + ",\r\n " + other,
    ),
    80,
  );
  const padding = ("X-Padding: " + "x".repeat(900) + "\r\n").repeat(300);
  f.s3.put(
    "late-cc",
    message("late-cc", received(team) + padding + "Cc: Group: " + other + ";\r\n"),
    80,
  );
  await f.restart();
  await f.wait(() => !f.s3.objects.size);
  expect(unread("main")).toBe(2);
  expect(unread("alpha")).toBe(2);
});

test("sweep recovers visible recipients in malformed fields without routing body or subject text", async () => {
  for (const [id, field] of [
    ["angle", "To: Bad <a@example.org, help@example.com"],
    ["folded", "Cc: Bad <a@example.org,\r\n HELP+Tag@Example.COM"],
    ["broken", "broken header\r\nCc: alias@example.com"],
    ["subject-space", "Subject : x\r\nCc: help@example.com"],
  ] as const) {
    f.s3.put(
      id,
      received(team) + field + "\r\nFrom: a@example.org\r\nSubject: " + id + "\r\n\r\nBody",
      80,
    );
  }
  f.s3.put("outside", message("outside " + other) + "\r\nTo: " + other, 80);
  await f.restart();
  await f.wait(() => !f.s3.objects.size);
  expect(unread("main")).toBe(5);
  expect(unread("alpha")).toBe(4);
  expect(await f.list()).toEqual([]);
});

test("sweep recovers quoted and folded addresses after an unclosed bracket", async () => {
  for (const [id, field] of [
    ["quoted", 'To: Bad <a@example.org, "help"@example.com'],
    ["comment", "To: Bad <a@example.org, help (desk)@example.com"],
    ["domain-fold", "To: Bad <a@example.org, help@\r\n example.com"],
  ] as const) {
    f.s3.put(
      id,
      "From: sender@example.org\r\n" + field + "\r\nSubject: " + id + "\r\n\r\nBody",
      80,
    );
  }
  await f.restart();
  await f.wait(() => !f.s3.objects.size);
  expect(unread("main")).toBe(0);
  expect(unread("alpha")).toBe(3);
});

test("a quoted local part of a foreign mailbox cannot route a copy here", async () => {
  f.s3.put(
    "foreign",
    'From: sender@example.org\r\nTo: "help@example.com"@example.org\r\nSubject: Foreign\r\n\r\nBody',
    80,
  );
  await f.restart();
  await f.wait(async () => !f.s3.has("foreign") || (await f.list()).length === 1);
  expect(unread("alpha")).toBe(0);
  expect(unread("main")).toBe(0);
  expect(f.s3.has("foreign")).toBe(true);
});

test("both addresses in an unclosed angle bracket reach their mailboxes without a for clause", async () => {
  f.s3.put(
    "unclosed",
    "From: sender@example.org\r\nTo: <team@example.com, help@example.com\r\nSubject: Pair\r\n\r\nBody",
    80,
  );
  await f.restart();
  await f.wait(() => !f.s3.has("unclosed"));
  expect(unread("main")).toBe(1);
  expect(unread("alpha")).toBe(1);
});

test("a Received token with repeated at signs is not an envelope address", async () => {
  const trace =
    "Return-Path: <sender@example.org>\r\n" + received("a" + "@".repeat(8192) + "example.org");
  f.s3.put("invalid-for", message("invalid-for", trace), 80);
  await f.restart();
  await f.wait(async () => !f.s3.has("invalid-for") || (await f.list()).length > 0);
  expect(f.s3.has("invalid-for")).toBe(false);
  expect(unread("main")).toBe(1);
});

for (const source of ["sns", "sweep"]) {
  test(source + " commits 5000 catch-all recipients in one mailbox write", async () => {
    await f.set("enabled", false);
    const db = f.instanceDb();
    db.exec(`CREATE TABLE receipt_writes(id INTEGER);
      CREATE TRIGGER count_writes AFTER UPDATE OF recipients_json ON inbox_intake
      WHEN NEW.state IN ('pending','delivered')
      BEGIN
        INSERT INTO receipt_writes VALUES(NEW.id);
        SELECT CASE WHEN (SELECT count(*) FROM receipt_writes) > 2 THEN RAISE(ABORT,'excess writes') END;
      END`);
    const writes = () =>
      db.query<{ n: bigint }, []>("SELECT count(*) n FROM receipt_writes").get()?.n;
    try {
      const addresses = Array.from({ length: 5000 }, (_, i) => "z" + i + "@example.com");
      f.s3.put(
        source,
        message(source, received(team)).replace("Team <" + team + ">", addresses.join(",\r\n ")),
        source === "sns" ? 0 : 80,
      );
      await f.set("enabled", true);
      if (source === "sns") {
        expect(await f.notify(source, addresses)).toBe(200);
      }
      await f.wait(() => !f.s3.has(source) || writes() === 2n);
      expect(writes()).toBe(1n);
      expect(f.s3.has(source)).toBe(false);
      expect(unread("main")).toBe(1);
      expect(unread("alpha")).toBe(0);
    } finally {
      db.close();
    }
  });
}

test("a real parser limit keeps the swept object until the signed envelope arrives", async () => {
  // PostalMime charges at least 64 bytes per physical header line.
  const headers = received(team) + "X: a\r\n".repeat(656_000) + "Cc: " + other + "\r\n";
  f.s3.put("incomplete", message("incomplete", headers), 80);
  await f.restart();
  await f.wait(async () =>
    (await (await f.call("GET", "/api/instance/inbox/waiting")).text()).includes(
      "Could not read all recipients",
    ),
  );
  expect(f.s3.has("incomplete")).toBe(true);
  expect(f.s3.calls).not.toContain("DELETE inbound/incomplete");
  expect(await f.notify("incomplete", [team, other])).toBe(200);
  await f.wait(() => !f.s3.has("incomplete"));
  expect(unread("main")).toBe(1);
  expect(unread("alpha")).toBe(1);
});
