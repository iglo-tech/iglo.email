import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  fixture,
  inbound,
  message,
  minute,
  other,
  team,
  unknown,
  unrouted,
} from "@/test/intake/fixture";
import { LAST_RESORT_MS } from "@/test/progress";
import { request } from "@/test/projects/fixture";
import { PRIMARY } from "@/test/projects/lifecycle-fixture";
import type { WaitingMessage } from "@/inbox/types";
import { defaults } from "@/settings/defaults";
import { writeStoredValue } from "@/settings/stored";
import { readJson } from "@/test/read-body";

// What hangs or spins is ended, by name, by the fixture's wait.
setDefaultTimeout(LAST_RESORT_MS);

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(false);
});
afterEach(() => f.close());

const waiting = "/api/instance/inbox/waiting";
const check = async () => (await f.call("POST", "/api/instance/inbox/check")).text();
const issues = async () =>
  (await readJson<{ data: Array<WaitingMessage> }>(await f.call("GET", waiting))).data;

const noScan = "No complete scan of S3 yet since the start or the last settings change.";
const found = "All originals written to S3 before 2026-01-05 01:54 UTC have been found.";
const secondPage = "list inbound/b";

test("the cutoff uses the start of the complete scan, and listed mail can still be waiting", async () => {
  f.clock.advance(50_000);
  f.s3.put("a");
  f.s3.put("b");
  f.s3.put("c", message("c"), 71);
  f.s3.errors.set(secondPage, "stall");
  f.s3.errors.set("GET inbound/c", "stall");
  await f.set("enabled", true);
  await f.wait(() => f.s3.calls.includes(secondPage));
  expect(await check()).toContain(noScan);
  f.clock.advance(10_000);
  f.s3.release(secondPage);
  await f.wait(() => f.s3.calls.includes("GET inbound/c"));
  expect(await check()).toContain(
    found + " 0 outstanding in addition to the messages under Undelivered mail.",
  );
  expect((await issues()).map((m) => m.ses_id)).toEqual(["c"]);
  f.s3.release("GET inbound/c");
  await f.wait(() => !f.s3.has("c"));
  expect(await issues()).toHaveLength(0);
  expect(await check()).toContain(found);
});

test("a failed page cannot advance the scan cutoff, and changes of prefix or bucket reset it", async () => {
  for (const id of ["a", "b", "c"]) {
    f.s3.put(id);
  }
  f.s3.errors.set(secondPage, "AccessDenied");
  await f.set("enabled", true);
  await f.wait(async () => (await f.live.logs()).includes("Could not sweep"));
  expect(await check()).toContain(noScan);
  f.s3.errors.clear();
  f.clock.advance(5 * minute);
  const completed = "All originals written to S3 before 2026-01-05 01:59 UTC have been found.";
  await f.wait(() => f.s3.calls.filter((c) => c === "list").length >= 4);
  await f.wait(async () => (await check()).includes(completed));
  f.s3.errors.set(secondPage, "AccessDenied");
  f.clock.advance(5 * minute);
  await f.wait(() => f.s3.calls.filter((c) => c === secondPage).length === 2);
  expect(await check()).toContain(completed);
  f.s3.errors.set("list", "AccessDenied");
  await f.set("s3_bucket", "other-example-mail");
  expect(await check()).toContain(noScan);
  f.s3.errors.clear();
  await f.restart();
  await f.wait(async () => (await check()).includes("have been found"));
  f.s3.errors.set("list", "AccessDenied");
  await f.set("s3_prefix", "other/");
  expect(await check()).toContain(noScan);
});

test("switching off during a page clears the cutoff even when the listing later succeeds", async () => {
  for (const id of ["a", "b", "c"]) {
    f.s3.put(id);
  }
  await f.set("enabled", true);
  await f.wait(() => f.s3.calls.filter((c) => c === "list").length === 2);
  await f.wait(async () => (await check()).includes(found));
  f.s3.errors.set(secondPage, "stall");
  f.clock.advance(5 * minute);
  await f.wait(() => f.s3.calls.includes(secondPage));
  await f.set("enabled", false);
  f.s3.release(secondPage);
  await f.wait(async () => (await check()).includes("successfully"));
  expect(await check()).toContain(noScan);
});

test("the outstanding count covers fresh leases, queued deliveries and cleanup without counting Late mail twice", async () => {
  f.s3.put("a");
  f.s3.put("b");
  f.s3.put("c");
  f.s3.errors.set("GET inbound/b", "stall");
  await f.set("enabled", true);
  expect(await f.notify("b")).toBe(200);
  await f.wait(() => f.s3.calls.includes("GET inbound/b"));
  expect(await f.notify("c")).toBe(200);
  expect(await check()).toContain("2 outstanding");
  f.s3.errors.set("DELETE inbound/c", "AccessDenied");
  f.s3.release("GET inbound/b");
  await f.wait(async () => (await f.live.logs()).includes("s3:DeleteObject"));
  expect(await check()).toContain("1 outstanding");
  f.s3.errors.clear();
  f.clock.advance(2 * minute);
  await f.wait(async () => (await check()).includes("0 outstanding"));
  expect(f.s3.has("c")).toBe(false);
});

test("disabled intake exposes only the preflight check, and one GET reads one byte", async () => {
  for (const [method, path] of [
    ["GET", unrouted],
    ["POST", unrouted + "/1"],
    ["DELETE", unrouted + "/1"],
    ["GET", waiting],
    ["DELETE", waiting + "/1"],
  ] as const) {
    expect((await f.call(method, path)).status).toBe(404);
  }
  expect(f.s3.calls).toEqual([]);
  f.s3.put("one");
  expect(await check()).toContain("successfully");
  expect(f.s3.ranges).toEqual(["bytes=0-0"]);
  expect(f.s3.calls).toEqual(["list", "GET inbound/one"]);
});

test("one native listing stays outstanding across concurrent checks, timeout, configuration change and sweep", async () => {
  f.s3.errors.set("list", "stall");
  const pending = Promise.all([check(), check(), check()]);
  await f.wait(() => f.s3.calls.includes("list"));
  await f.call("GET", "/health");
  f.clock.advance(30_001);
  const responses = await pending;
  expect(responses.every((result) => result.includes("in time"))).toBe(true);
  await f.set("enabled", true);
  expect(await check()).toContain("in progress");
  f.clock.advance(6 * minute);
  await f.call("GET", "/health");
  expect(f.s3.calls).toEqual(["list"]);
  f.s3.put("recovered");
  f.s3.release("list");
  await f.wait(async () => (await check()).includes("successfully"));
  expect(f.s3.calls).toEqual(["list", "list", "GET inbound/recovered"]);
});

test("changing buckets invalidates a shared check and keeps its listing slot until settlement", async () => {
  f.s3.errors.set("list", "stall");
  expect((await fetch(f.s3.endpoint + "/health")).status).toBe(403);
  const original = check();
  await f.wait(() => f.s3.calls.includes("list"));
  expect((await fetch(f.s3.endpoint + "/")).status).toBe(403);
  await f.set("s3_bucket", "other-mail");
  const changed = check();
  await f.call("GET", "/health");
  f.clock.advance(30_001);
  expect(await original).toContain("settings changed");
  expect(await changed).toContain("in progress");
  expect(f.s3.calls).toEqual(["list"]);
  f.s3.release("list");
  f.s3.errors.set("list", "NoSuchBucket");
  await f.wait(async () => (await check()).includes("bucket name"));
  expect(f.s3.calls).toEqual(["list", "list"]);
});

test("a reopened disabled inbox with the old empty prefix permits unrelated single and full saves without rewriting it", async () => {
  const path = "/api/instance/settings";
  await f.restart(() => {
    const db = f.instanceDb();
    for (const [key, value] of Object.entries(defaults)) {
      if (key.startsWith("inbox.")) {
        writeStoredValue(db, key, key === "inbox.s3_prefix" ? "" : value);
      }
    }
    db.close();
  });
  const read = async () =>
    (await readJson<{ data: Record<string, unknown> }>(await f.call("GET", path))).data;
  expect((await read())["inbox.s3_prefix"]).toBe("");
  expect((await f.call("PUT", path + "/messaging.max_send_rate", 23)).status).toBe(200);
  const saved = await read();
  expect(saved["messaging.max_send_rate"]).toBe(23);
  expect(saved["inbox.s3_prefix"]).toBe("");
  expect((await f.call("PUT", path, { ...saved, "messaging.max_send_rate": 24 })).status).toBe(200);
  expect(await check()).toContain("inbound/");
  const enabling = await f.call("PUT", path + "/inbox.enabled", true);
  expect(enabling.status).toBe(400);
  expect(await enabling.text()).toContain("inbound/");
  expect(await read()).toMatchObject({
    "messaging.max_send_rate": 24,
    "inbox.s3_prefix": "",
    "inbox.enabled": false,
  });
  expect(f.s3.calls).toEqual([]);
});

test("dedicated prefix is required, prevents neighbouring keys, and diagnostics distinguish invalid fields", async () => {
  const invalid = ["mail", "/mail/", String.raw`mail\part/`, "mail/../", "./"];
  await f.set("s3_prefix", "");
  expect(await check()).toContain("inbound/");
  expect(f.s3.calls).toEqual([]);
  for (const prefix of invalid) {
    const response = await f.call("PUT", "/api/instance/settings/inbox.s3_prefix", prefix);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("inbound/");
  }
  for (const [key, value, example] of [
    ["s3_access_key", "bad", "key ID"],
    ["s3_secret_key", "bad", "secret access key"],
    ["s3_bucket", "Bad_Bucket", "example-mail"],
    ["s3_region", "mars-1", "eu-west-1"],
  ] as const) {
    const response = await f.call("PUT", "/api/instance/settings/inbox." + key, value);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(example);
  }
  await f.set("s3_prefix", "mail/");
  await f.set("enabled", true);
  for (const prefix of ["", ...invalid]) {
    const response = await f.call("PUT", "/api/instance/settings/inbox.s3_prefix", prefix);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("inbound/");
  }
  expect(
    await f.notify("one", [team], {
      action: { type: "S3", bucketName: "example-mail", objectKey: "mail-archive/one" },
    }),
  ).toBe(400);
  expect(f.s3.calls).not.toContain("GET mail-archive/one");
});

test("SES encryption metadata and KMS notices protect even mail-shaped bytes, while bucket encryption is fine", async () => {
  const keys = ["key-v2", "key", "cek-alg", "iv"];
  for (const key of keys) {
    f.s3.put(key, message(key), 80, { ["x-amz-meta-x-amz-" + key]: "synthetic" });
  }
  expect(await check()).toContain("Message encryption");
  await f.set("enabled", true);
  await f.wait(
    async () =>
      (await issues()).filter((r) => r.reason.includes("Message encryption")).length ===
      keys.length,
  );
  f.s3.put("notice");
  expect(
    await f.notify("notice", [team], {
      action: {
        type: "S3",
        bucketName: "example-mail",
        objectKey: "inbound/notice",
        kmsKeyArn: "arn:aws:kms:eu-west-1:123456789012:alias/example",
      },
    }),
  ).toBe(200);
  expect(f.s3.calls).not.toContain("GET inbound/notice");
  f.s3.put("server", message("server"), 0, { "x-amz-server-side-encryption": "AES256" });
  expect(await f.notify("server")).toBe(200);
  await f.wait(() => !f.s3.has("server"));
  expect(await check()).toContain("Message encryption");
  expect(await f.live.logs()).toContain("server-side encryption");
  expect(await issues()).toHaveLength(keys.length + 1);
  for (const row of await issues()) {
    expect(row.reason).toContain("Message encryption");
    expect(row.delete_from_s3).toBe(false);
    expect((await f.call("DELETE", waiting + "/" + row.id)).status).toBe(204);
  }
  f.clock.advance(100 * 1440 * minute);
  await f.restart();
  expect(await issues()).toEqual([]);
  expect(f.s3.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE inbound/server"]);
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")
      ?.unread(0).unread,
  ).toBe(1);
});

test("missing and headerless objects remain visible until an operator clears them", async () => {
  await f.set("enabled", true);
  for (const [id, body] of [
    ["empty", ""],
    ["binary", "no headers\r\n\r\nFrom: body@example.org"],
  ] as const) {
    f.s3.put(id, body);
    expect(await f.notify(id)).toBe(200);
  }
  expect(await f.notify("lost")).toBe(200);
  await f.wait(async () => (await issues()).length === 3);
  await f.restart();
  expect(f.s3.objects.size).toBe(2);
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")
      ?.unread(0).unread,
  ).toBe(0);
  for (const row of await issues()) {
    expect(row.delete_from_s3).toBe(row.ses_id !== "lost");
    if (row.delete_from_s3) {
      expect(row.reason).toContain("under a new name");
      expect(row.reason).toContain("70 minutes");
      expect(row.dismiss_label).toBe("Delete original from S3");
    } else {
      expect(row.dismiss_label).toBe("Dismiss");
    }
    expect((await f.call("DELETE", waiting + "/" + row.id)).status).toBe(204);
  }
  await f.wait(() => f.s3.objects.size === 0);
  expect(await issues()).toEqual([]);
  expect(f.s3.calls).not.toContain("DELETE inbound/lost");
});

test("valid large envelopes arrive intact, refusal logs explain raw delivery and the topic", async () => {
  await f.set("enabled", true);
  expect(
    (
      await request(f.live.port, PRIMARY, inbound, {
        method: "POST",
        body: JSON.stringify({ notificationType: "Received" }),
      })
    ).status,
  ).toBe(400);
  expect(await f.notify("wrong", [team], {}, "arn:aws:sns:eu-west-1:123456789012:wrong")).toBe(400);
  const logs = await f.live.logs();
  expect(logs).toContain("raw message delivery");
  expect(logs).toContain("topic ARN");
  f.s3.put("large-envelope");
  expect(
    await f.notify("large-envelope", [
      ...Array.from({ length: 499 }, (_, i) => `person${i}@example.org`),
      other,
    ]),
  ).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  expect((await f.list())[0]?.recipients.length).toBe(499);
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "alpha")
      ?.unread(0).unread,
  ).toBe(1);
});

test("credential changes wake failed reads and dismissing a pending object keeps its bytes", async () => {
  await f.set("enabled", true);
  for (const id of ["retry", "stop"]) {
    f.s3.put(id);
    f.s3.errors.set("GET inbound/" + id, "AccessDenied");
    expect(await f.notify(id, [team, unknown])).toBe(200);
  }
  await f.wait(async () => (await issues()).length === 2);
  const stopped = (await issues()).find((row) => row.ses_id === "stop")!;
  expect((await f.call("DELETE", waiting + "/" + stopped.id)).status).toBe(204);
  f.s3.errors.clear();
  await f.set("s3_secret_key", "synthetic-new-secret");
  await f.wait(async () => (await f.list()).length === 1);
  expect(await issues()).toEqual([]);
  expect(f.s3.has("stop")).toBe(true);
  expect(f.s3.calls.filter((c) => c === "GET inbound/stop")).toHaveLength(1);
});

test("binary data with a later header stays in S3, while an ordinary SES trace reaches the mailbox", async () => {
  await f.set("enabled", true);
  const bytes = randomBytes(200_000);
  bytes.write("\u0000\r\nFrom: sender@example.org\r\n");
  const invalid = [
    bytes,
    "From sender@example.org Fri Jan 2 01:00:00 2026\r\n" + message("mbox"),
    "Bad Field: value\r\n" + message("space"),
    "É: value\r\n" + message("high"),
    ": value\r\n" + message("empty"),
    "X:" + "x".repeat(997) + "\r\n" + message("too-long"),
    "X: a\u001bb\r\n" + message("control"),
  ];
  for (const [i, body] of invalid.entries()) {
    const id = "notmail-" + i;
    f.s3.put(id, body);
    expect(await f.notify(id)).toBe(200);
  }
  const trace =
    "Return-Path: <sender@example.org>\r\nReceived: from sender.example.org by inbound-smtp.eu-west-1.amazonaws.com with SMTP id mail for team@example.com; Fri, 2 Jan 2026 01:00:00 +0000\r\n";
  f.s3.put("limit", message("limit", "X:" + "x".repeat(996) + "\r\n"));
  expect(await f.notify("limit")).toBe(200);
  f.s3.put("mail", message("mail", trace));
  expect(await f.notify("mail")).toBe(200);
  await f.wait(() => !f.s3.has("mail"));
  expect(f.s3.calls.filter((c) => c.startsWith("DELETE"))).toEqual([
    "DELETE inbound/limit",
    "DELETE inbound/mail",
  ]);
  expect(await issues()).toHaveLength(invalid.length);
  expect(
    f.live.instance
      .inboxes()
      .find((p) => p.slug === "main")
      ?.unread(0).unread,
  ).toBe(2);
});

test("an inbox settings change reports the next wrong topic immediately", async () => {
  await f.set("enabled", true);
  const wrong = () => f.notify("wrong", [team], {}, "arn:aws:sns:eu-west-1:123456789012:wrong");
  expect(await wrong()).toBe(400);
  expect(await wrong()).toBe(400);
  await f.set("ses_topic_arns", ["arn:aws:sns:eu-west-1:123456789012:changed"]);
  expect(await wrong()).toBe(400);
  expect((await f.live.logs()).split("topic ARN")).toHaveLength(3);
});

test("one refusal per reason per hour preserves an earlier warning through 5200 unsigned posts", async () => {
  await f.set("enabled", true);
  f.s3.put("stranded");
  expect(await f.notify("stranded", [unknown])).toBe(200);
  await f.wait(async () => (await f.list()).length === 1);
  const post = async (body: string, host = PRIMARY) => {
    const response = await request(f.live.port, host, inbound, { method: "POST", body });
    await response.text();
    return response.status;
  };
  for (let batch = 0; batch < 260; batch++) {
    const statuses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        post(
          JSON.stringify({ untrusted: "private-" + batch + "-" + i }),
          i % 2 ? PRIMARY : "other.example.org",
        ),
      ),
    );
    expect(statuses.every((status) => status === 400)).toBe(true);
  }
  for (let i = 0; i < 2; i++) {
    expect(await post("x".repeat(256 * 1024 + 1))).toBe(413);
    expect(await f.notify("wrong", [team], {}, "arn:aws:sns:eu-west-1:123456789012:wrong")).toBe(
      400,
    );
    expect(await post('{"Type":"Notification"}')).toBe(400);
  }
  f.clock.advance(59 * minute);
  expect(await post("{}")).toBe(400);
  const logs = await f.live.logs();
  expect(logs).toContain("SES stranded has unrouted recipients");
  expect(logs).not.toContain("private-");
  for (const reason of [
    "raw message delivery",
    "topic ARN",
    "signature and timestamp",
    "256 KiB",
  ]) {
    expect(logs.split(reason)).toHaveLength(2);
  }
  f.clock.advance(minute);
  expect(await post("{}")).toBe(400);
  expect((await f.live.logs()).split("raw message delivery")).toHaveLength(3);
});
