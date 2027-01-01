import { test, expect } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { openDatabase } from "@/db/connection";
import { saveReports } from "@/deliverability/reports";
import { InboxStore } from "@/inbox/store";
import { must } from "@/invariant";
import { openInstanceDatabase } from "@/projects/instance";
import { INSTANCE_DATABASE, projectDirectory } from "@/projects/layout";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { createInstanceSettings } from "@/settings/instance";
import { envelope, network, TOPIC } from "@/test/bounces/ses-fixture";
import { request } from "@/test/projects/fixture";
import {
  createProject,
  openLifecycle,
  PRIMARY,
  projectSession,
  projectCall,
} from "@/test/projects/lifecycle-fixture";
import { asBody, readJson } from "@/test/read-body";
import { TestClock } from "@/test/server/fixture";
import {
  bucket,
  fakeS3,
  fixture,
  inbound,
  prefix,
  secret,
  team,
  other,
  message,
  minute,
} from "@/test/intake/fixture";
import { watchTest } from "@/test/watch-test";

function record(count: number, disposition: string, spf: string, dkim: string) {
  return `<record><row><source_ip>192.0.2.1</source_ip><count>${count}</count><policy_evaluated><disposition>${disposition}</disposition><spf>${spf}</spf><dkim>${dkim}</dkim></policy_evaluated></row><identifiers><header_from>example.com</header_from></identifiers></record>`;
}
function xml(id: string) {
  return `<feedback><report_metadata><org_name>Receiver</org_name><report_id>${id}</report_id><date_range><begin>1700000000</begin><end>1700086400</end></date_range></report_metadata><policy_published><domain>Example.COM</domain></policy_published>${record(7, "none", "pass", "fail")}${record(2, "reject", "fail", "fail")}${record(3, "quarantine", "fail", "pass")}</feedback>`;
}
function mail(
  data: Uint8Array,
  name = "report.xml",
  subject = "Report domain: example.com Submitter: receiver.example Report-ID: 1",
) {
  return [
    "From: sender@example.net",
    "To: " + team,
    "Subject: " + subject,
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=part",
    "",
    "--part",
    "Content-Type: text/plain",
    "",
    "See attachment",
    "--part",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="' + name + '"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(data).toString("base64"),
    "--part--",
    "",
  ].join("\r\n");
}

const path = "/api/deliverability/dmarc";
async function stats(f: Awaited<ReturnType<typeof fixture>>, host = PRIMARY) {
  const result = await projectCall(f.live, host, await projectSession(f.live, host), "GET", path);
  expect(result.status).toBe(200);
  return asBody<{ data: { results: Array<unknown>; total: number; failed: number } }>(
    JSON.parse(result.text),
  ).data;
}

// Python zipfile, ZIP_DEFLATED, one report.xml containing xml("zip").
const zip = Buffer.from(
  "UEsDBBQAAAAIAGpfnV3du5VSJwEAANIDAAAKAAAAcmVwb3J0LnhtbNWTyU7DMBCG3yhuC6IgjeaCOCIkXiCa2pN2aLxgO2V5ehzSpoH2ABckfPHM79k+2YaG2axIbxEiBx9zbTmToUwIPq5rR5bxkTXLjiOoUTpEi8F3CaCOLpRkriO5dYla8Voczpez/QI1KMDODPL11WUv9z6oaao6mSf4VvRbHbpVK2nDfStvqVS7eyUbWq5uH+5LjUEDdRoeWfvY7/4FIfkuaq4l4PxmUc2qRTUHdRRB+85lXIIajEN33lHblTH77pKCT5LFO3Tecek9USCFBgOlVKoWC8xWLDYkbQnrzXHASUX1OZkYdlka4ZgQNkyGY91Eb5H3nNpbUNMDUF9y1Aj6e+DFD4EjP7HOZ5AHxP+EfPFD5OeOytvMcvamv2MPN/9n2Gr8xx9QSwECFAMUAAAACABqX51d3buVUicBAADSAwAACgAAAAAAAAAAAAAAgAEAAAAAcmVwb3J0LnhtbFBLBQYAAAAAAQABADgAAABPAQAAAAA=",
  "base64",
);

test("routed reports survive restart, dedupe across mailboxes and wrappers, and stay project local", async () => {
  const f = await fixture();
  try {
    const main = f.project();
    try {
      main.saveMailbox({ address: "second@example.com" });
    } finally {
      main.db.close();
    }
    const raw = mail(Buffer.from(xml("shared")), "sample.bin", "Aggregate results");
    f.s3.put("one", raw);
    expect(
      await f.notify("one", [team, "second@example.com", other, "alias+tag@example.com"]),
    ).toBe(200);
    await f.wait(() => !f.s3.has("one"));
    f.s3.put("two", mail(gzipSync(xml("shared")), "report.xml.gz"));
    expect(await f.notify("two", ["catch@example.com"])).toBe(200);
    await f.wait(() => !f.s3.has("two"));
    f.s3.put("zip", mail(zip, "report.zip"));
    expect(await f.notify("zip", [team])).toBe(200);
    await f.wait(() => !f.s3.has("zip"));
    f.s3.put("sweep", mail(gzipSync(xml("sweep")), "report.gz"), 80);
    await f.restart();
    await f.wait(() => !f.s3.has("sweep"));
    for (const p of f.live.instance.inboxes()) {
      expect(p.unread(0).unread).toBe(0);
    }
    const data = await stats(f);
    expect(data).toMatchObject({ total: 3, failed: 0 });
    expect(data.results).toHaveLength(3);
    for (const row of data.results) {
      expect(row).toMatchObject({
        policy_domain: "example.com",
        period_begin: 1_700_000_000,
        period_end: 1_700_086_400,
        messages: 12,
        spf_pass: 7,
        dkim_pass: 3,
        dmarc_pass: 10,
        none: 7,
        reject: 2,
        quarantine: 3,
      });
    }
    expect(await stats(f, "alpha.example.com")).toMatchObject({ total: 1, failed: 0 });
  } finally {
    await f.close();
  }
});

test("kept reports are complete on repair and expire without a mailbox copy", async () => {
  const f = await fixture();
  try {
    await f.set("s3_keep_days", 1);
    const kept = "/api/instance/inbox/kept";
    const list = async () =>
      (
        await readJson<{ data: Array<{ repair: { status: string; skipped: number } | null }> }>(
          await f.call("GET", kept),
        )
      ).data;
    f.s3.put("kept", mail(Buffer.from(xml("kept"))));
    expect(await f.notify("kept", [team])).toBe(200);
    await f.wait(async () => (await list()).length === 1);
    await f.restart();
    expect((await f.call("POST", kept + "/reingest")).status).toBe(202);
    await f.wait(async () => (await list())[0]?.repair?.status === "complete");
    expect((await list())[0]?.repair?.skipped).toBe(1);
    f.clock.advance(1441 * minute);
    await f.wait(() => !f.s3.has("kept"));
    expect(await stats(f)).toMatchObject({ total: 1, failed: 0 });
    const project = f.project();
    try {
      expect(project.threads({}).threads).toHaveLength(0);
    } finally {
      project.db.close();
    }
  } finally {
    await f.close();
  }
});

test("broken reports leave diagnostics, ordinary XML and DMARC discussion remain mail", async () => {
  const f = await fixture();
  try {
    const reportName = "receiver.example!example.com!1700000000!1700086400.xml";
    const oversized = gzipSync(Buffer.alloc(9 * 1024 * 1024));
    const cases = [
      mail(Buffer.from("bad"), reportName + ".gz", "Aggregate results"),
      mail(Buffer.from(xml("bad").replace("<count>2", "<count>-2"))),
      mail(Buffer.from(xml("rows").replace("<count>2</count>", "<count>17</count></row><row>"))),
      mail(
        Buffer.from(
          xml("policies").replace("<spf>fail", "</policy_evaluated><policy_evaluated><spf>fail"),
        ),
      ),
      mail(Buffer.from('<!DOCTYPE feedback [<!ENTITY x "no">]>' + xml("doctype")), reportName),
      mail(oversized, reportName + ".gz"),
      mail(zip.subarray(0, 100), reportName + ".zip"),
    ];
    for (const [i, raw] of cases.entries()) {
      const id = "broken" + i;
      f.s3.put(id, raw);
      expect(await f.notify(id, [team])).toBe(200);
      await f.wait(() => !f.s3.has(id));
    }
    expect(await stats(f)).toMatchObject({
      total: 0,
      failed: cases.length,
      failures: expect.arrayContaining([
        expect.objectContaining({ error: "invalid_or_oversized" }),
      ]),
    });
    const unread = () =>
      f.live.instance
        .inboxes()
        .find((p) => p.slug === "main")
        ?.unread(0).unread;
    expect(unread()).toBe(0);
    f.s3.put("invoice", mail(Buffer.from("<invoice/>"), "invoice.xml", "DMARC report discussion"));
    f.s3.put("talk", message("DMARC report", "Authentication-Results: mx.example; dmarc=pass\r\n"));
    const subject = "Report domain: example.org Submitter: mx.example.org Report-ID: 42";
    f.s3.put(
      "question",
      "From: sender@example.net\r\nTo: " +
        team +
        "\r\nSubject: " +
        subject +
        "\r\n\r\nWhat does this mean?",
    );
    f.s3.put("other-xml", mail(Buffer.from("<invoice/>"), "invoice.xml", subject));
    // Python zipfile, one deflated invoice.pdf.
    const invoiceZip = Buffer.from(
      "UEsDBBQAAAAIANJmnV00il6eCgAAAAgAAAALAAAAaW52b2ljZS5wZGZTDXBx0zXUMwUAUEsBAhQDFAAAAAgA0madXTSKXp4KAAAACAAAAAsAAAAAAAAAAAAAAIABAAAAAGludm9pY2UucGRmUEsFBgAAAAABAAEAOQAAADMAAAAAAA==",
      "base64",
    );
    f.s3.put("pdf", mail(invoiceZip, "invoice.zip", subject));
    f.s3.put("order", mail(Buffer.from("PK order number 42"), "order.bin", subject));
    f.s3.put("gzip", mail(oversized, "archive.gz", subject));
    f.s3.put(
      "survey",
      mail(Buffer.from("<feedback><score>5</score></feedback>"), "survey.xml", subject),
    );
    const ordinary = ["invoice", "talk", "question", "other-xml", "pdf", "order", "gzip", "survey"];
    for (const id of ordinary) {
      expect(await f.notify(id, [team])).toBe(200);
      await f.wait(() => !f.s3.has(id));
    }
    expect(unread()).toBe(ordinary.length);
    expect(await stats(f)).toMatchObject({ total: 0, failed: cases.length });
  } finally {
    await f.close();
  }
});

interface DmarcResponse {
  results: Array<{
    received_at: string;
    policy_domain: string;
    period_begin: number;
    period_end: number;
    messages: number;
    spf_pass: number;
    dkim_pass: number;
    dmarc_pass: number;
    none: number;
    quarantine: number;
    reject: number;
  }>;
  failures: Array<{ received_at: string; error: string }>;
  total: number;
  failed: number;
  page: number;
  per_page: number;
}

async function sharedFixture() {
  const clock = new TestClock();
  clock.advance(3 * 1440 * minute);
  const provisioned = new TestClock();
  const dataDir = await mkdtemp(join(tmpdir(), "dmarc-shared-"));
  const s3 = await fakeS3(clock);
  const sns = network();
  const watch = watchTest({
    progress: () => `${new Set(s3.calls).size} S3 operations, ${s3.objects.size} objects left`,
    describe: () => s3.calls.slice(-20).join(", "),
  });

  const db = openInstanceDatabase(dataDir, provisioned);
  try {
    db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
    const now = provisioned.now().toISOString();
    placeRestoreHold(db, now);
    releaseRestoreHold(db, must(holdRecord(db), "hold"), now);
    const settings = createInstanceSettings(db, provisioned);
    settings.update((current) => ({
      ...current,
      "inbox.ses_topic_arns": [TOPIC],
      "inbox.s3_bucket": bucket,
      "inbox.s3_prefix": prefix,
      "inbox.s3_region": "eu-west-1",
      "inbox.s3_access_key": "AKIASYNTHETIC0000000",
      "inbox.s3_secret_key": secret,
      "inbox.enabled": true,
    }));
    settings.close();
    const store = new InboxStore(db, dataDir, provisioned);
    await store.prepare();
    store.saveMailbox({
      address: "dmarc@alpha.test",
      aliases: [
        { address: "mixed@beta.test", display_name: "Mixed" },
        { address: "dmarc@unmapped.test", display_name: "Unmapped" },
      ],
    });
    store.saveMailbox({
      address: "dmarc@beta.test",
      catch_all_domain: "gamma.test",
    });
  } finally {
    db.close();
  }

  const live = await openLifecycle(clock, {
    dataDir,
    transports: { inboxEndpoint: s3.endpoint, snsFetch: sns.fetch },
  });

  const notify = async (id: string, recipients: Array<string>) => {
    const now = clock.now().toISOString();
    const body = envelope(
      { clock },
      {
        TopicArn: TOPIC,
        Timestamp: now,
        Message: JSON.stringify({
          notificationType: "Received",
          mail: {
            timestamp: now,
            messageId: id,
            source: "sender@example.net",
            destination: recipients,
          },
          receipt: {
            timestamp: now,
            recipients,
            spamVerdict: { status: "PASS" },
            virusVerdict: { status: "PASS" },
            spfVerdict: { status: "PASS" },
            dkimVerdict: { status: "PASS" },
            dmarcVerdict: { status: "GRAY" },
            action: {
              type: "S3",
              topicArn: TOPIC,
              bucketName: bucket,
              objectKey: prefix + id,
            },
          },
        }),
      },
    );
    const response = await request(live.port, PRIMARY, inbound, {
      method: "POST",
      headers: { "x-amz-sns-message-type": "Notification" },
      body: JSON.stringify(body),
    });
    return response.status;
  };

  const wait = (done: () => boolean | Promise<boolean>) =>
    watch.until("shared dmarc intake", () => {
      clock.advance(0);
      return done();
    });

  /** No message is claimed, whose last S3 call a step of the clock would cut. */
  const settled = () =>
    wait(() => {
      const handle = openDatabase(dataDir, INSTANCE_DATABASE);
      try {
        return !handle.query("SELECT 1 FROM inbox_intake WHERE lease_until IS NOT NULL").get();
      } finally {
        handle.close();
      }
    });

  const ownerStats = async (query = "") => {
    const response = await live.call("GET", "/api/instance/deliverability/dmarc" + query);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return asBody<{ data: DmarcResponse }>(JSON.parse(text)).data;
  };

  const projectStats = async (host: string, query = "") => {
    const session = await projectSession(live, host);
    const result = await projectCall(live, host, session, "GET", path + query);
    expect(result.status, result.text).toBe(200);
    return asBody<{ data: DmarcResponse }>(JSON.parse(result.text)).data;
  };

  const summary = async () => {
    const response = await live.call("GET", "/api/instance/inbox/summary");
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return asBody<{ data: { unread: number } }>(JSON.parse(text)).data;
  };

  const mapDomains = async (entries: Array<{ domain: string; project_id: string | null }>) => {
    const current = await readJson<{
      data: { revision: number; projects: Array<{ slug: string; id: string }> };
    }>(await live.call("GET", "/api/instance/domain-mappings"));
    const saved = await live.call("PUT", "/api/instance/domain-mappings", {
      revision: current.data.revision,
      mappings: entries,
    });
    expect(saved.status, await saved.text()).toBe(200);
    clock.advance(1);
  };

  const projectIds = async () => {
    const current = await readJson<{
      data: { projects: Array<{ slug: string; id: string }> };
    }>(await live.call("GET", "/api/instance/domain-mappings"));
    return new Map(current.data.projects.map((p) => [p.slug, p.id]));
  };

  const inboxFiles = () => {
    const dir = join(dataDir, "inbox");
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  const pushCount = () => {
    const handle = openDatabase(dataDir, INSTANCE_DATABASE);
    try {
      return Number(
        must(
          handle.query<{ n: bigint }, []>("SELECT count(*) n FROM push_outbox").get(),
          "push count",
        ).n,
      );
    } finally {
      handle.close();
    }
  };

  return {
    clock,
    dataDir,
    s3,
    live,
    notify,
    wait,
    settled,
    ownerStats,
    projectStats,
    summary,
    mapDomains,
    projectIds,
    inboxFiles,
    pushCount,
    async close() {
      watch.stop();
      s3.close();
      await live.close();
      expect(live.failures).toEqual([]);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("shared instance inbox scopes DMARC reports and failures by mapped domain, remaps live, and isolates identities", async () => {
  const f = await sharedFixture();
  try {
    // Zero-project mode: unmapped report is intercepted and visible only to owner.
    const unmappedRaw = mail(Buffer.from(xml("zero-project")), "report.xml");
    f.s3.put("unmapped", unmappedRaw);
    expect(await f.notify("unmapped", ["dmarc@unmapped.test"])).toBe(200);
    await f.wait(() => !f.s3.has("unmapped"));
    expect((await f.summary()).unread).toBe(0);
    expect(f.inboxFiles()).toHaveLength(0);
    expect(f.pushCount()).toBe(0);
    expect(await f.ownerStats()).toMatchObject({ total: 1, failed: 0 });

    // Owner endpoint requires instance administrator session and refuses API credentials.
    expect((await request(f.live.port, PRIMARY, "/api/instance/deliverability/dmarc")).status).toBe(
      401,
    );
    expect(
      (
        await request(f.live.port, PRIMARY, "/api/instance/deliverability/dmarc", {
          headers: { authorization: "Basic dGVzdDp0b2tlbg==" },
        })
      ).status,
    ).toBe(401);

    // Create two projects and map alpha.test -> alpha, beta.test -> beta.
    await createProject(f.live, { slug: "alpha", name: "Alpha", hostname: "alpha.test" });
    await createProject(f.live, { slug: "beta", name: "Beta", hostname: "beta.test" });
    expect(
      (
        await request(f.live.port, "alpha.test", "/api/instance/deliverability/dmarc", {
          headers: { cookie: f.live.operator.cookie },
        })
      ).status,
    ).toBe(404);
    const ids = await f.projectIds();
    const alphaId = must(ids.get("alpha"), "alpha id");
    const betaId = must(ids.get("beta"), "beta id");
    await f.mapDomains([
      { domain: "alpha.test", project_id: alphaId },
      { domain: "beta.test", project_id: betaId },
    ]);

    // Pre-cutover legacy project.db DMARC stats remain visible and deduplicate by identity.
    const alphaDb = openDatabase(projectDirectory(f.dataDir, "alpha"));
    try {
      saveReports(
        alphaDb,
        "legacy-digest-1",
        {
          reports: [
            {
              key: Bun.SHA256.hash(
                JSON.stringify([
                  "receiver",
                  "legacy-only",
                  "alpha.test",
                  1_700_000_000,
                  1_700_086_400,
                ]),
                "hex",
              ),
              policy_domain: "alpha.test",
              begin: 1_700_000_000,
              end: 1_700_086_400,
              messages: 5,
              spf_pass: 5,
              dkim_pass: 5,
              dmarc_pass: 5,
              none: 5,
              quarantine: 0,
              reject: 0,
            },
          ],
          error: "",
        },
        "2026-01-01T00:00:00.000Z",
      );
      saveReports(
        alphaDb,
        "legacy-broken-1",
        { reports: [], error: "invalid_or_oversized" },
        "2026-01-01T00:00:01.000Z",
      );
    } finally {
      alphaDb.close();
    }

    // Mapped report + duplicate wrapper for alpha.test -> deduplicated to 1 shared + 1 legacy = 2.
    f.s3.put("alpha-xml", mail(Buffer.from(xml("same-id")), "report.xml"));
    expect(await f.notify("alpha-xml", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(() => !f.s3.has("alpha-xml"));
    f.s3.put("alpha-gz", mail(gzipSync(xml("same-id")), "report.xml.gz"));
    expect(await f.notify("alpha-gz", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(() => !f.s3.has("alpha-gz"));
    // Post-cutover replay of a report whose identity already exists in legacy project.db dedupes!
    f.s3.put(
      "alpha-legacy-dup",
      mail(Buffer.from(xml("legacy-only").replace("Example.COM", "alpha.test")), "legacy.xml"),
    );
    expect(await f.notify("alpha-legacy-dup", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(() => !f.s3.has("alpha-legacy-dup"));

    // Same report identity arriving separately for beta.test -> visible to beta, owner dedupes!
    f.s3.put("beta-xml", mail(Buffer.from(xml("same-id")), "beta.xml", "Beta copy"));
    expect(await f.notify("beta-xml", ["dmarc@beta.test"])).toBe(200);
    await f.wait(() => !f.s3.has("beta-xml"));

    // Broken report for alpha.test -> visible as failure to alpha and owner, hidden from beta.
    const reportName = "receiver.example!alpha.test!1700000000!1700086400.xml.gz";
    f.s3.put("alpha-bad", mail(Buffer.from("bad"), reportName, "Aggregate results"));
    expect(await f.notify("alpha-bad", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(() => !f.s3.has("alpha-bad"));

    expect((await f.summary()).unread).toBe(0);
    expect(f.inboxFiles()).toHaveLength(0);
    expect(f.pushCount()).toBe(0);

    // Alpha sees its shared report + legacy report (2 total) and shared + legacy failures (2 failed).
    const alphaBefore = await f.projectStats("alpha.test");
    expect(alphaBefore).toMatchObject({ total: 2, failed: 2 });
    expect(alphaBefore.results.map((r) => [r.policy_domain, r.messages])).toEqual([
      ["example.com", 12],
      ["alpha.test", 5],
    ]);
    // Pagination across shared/legacy boundary.
    expect(
      (await f.projectStats("alpha.test", "?page=1&per_page=1")).results[0]?.policy_domain,
    ).toBe("example.com");
    expect(
      (await f.projectStats("alpha.test", "?page=2&per_page=1")).results[0]?.policy_domain,
    ).toBe("alpha.test");

    // Beta sees its own copy of "same-id" (1 total, 0 failed), never alpha's or unmapped's.
    expect(await f.projectStats("beta.test")).toMatchObject({ total: 1, failed: 0 });

    // Owner sees zero-project + deduplicated same-id + legacy-only (3 total) and 1 shared failure.
    expect(await f.ownerStats()).toMatchObject({ total: 3, failed: 1 });

    // Remapping alpha.test -> beta immediately transfers shared report and failure visibility.
    // Beta deduplicates "same-id" across alpha.test/beta.test and gains "legacy-only" + 1 failure.
    await f.mapDomains([{ domain: "alpha.test", project_id: betaId }]);
    expect(await f.projectStats("alpha.test")).toMatchObject({ total: 1, failed: 1 });
    expect(await f.projectStats("beta.test")).toMatchObject({ total: 2, failed: 1 });

    // Add a distinct report for alpha.test (now mapped to beta) and confirm live transfer.
    f.s3.put("alpha-new", mail(Buffer.from(xml("beta-owned")), "new.xml"));
    expect(await f.notify("alpha-new", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(() => !f.s3.has("alpha-new"));
    expect(await f.projectStats("beta.test")).toMatchObject({ total: 3, failed: 1 });
    expect(await f.projectStats("alpha.test")).toMatchObject({ total: 1, failed: 1 });

    // Unmap alpha.test -> shared reports on alpha.test become owner-only immediately.
    await f.mapDomains([{ domain: "alpha.test", project_id: null }]);
    expect(await f.projectStats("beta.test")).toMatchObject({ total: 1, failed: 0 });
    expect(await f.ownerStats()).toMatchObject({ total: 4, failed: 1 });
  } finally {
    await f.close();
  }
});

test("shared instance inbox keeps swept and mixed envelopes owner-only and delivers ordinary mail", async () => {
  const f = await sharedFixture();
  try {
    await createProject(f.live, { slug: "alpha", name: "Alpha", hostname: "alpha.test" });
    await createProject(f.live, { slug: "beta", name: "Beta", hostname: "beta.test" });
    const ids = await f.projectIds();
    await f.mapDomains([
      { domain: "alpha.test", project_id: must(ids.get("alpha"), "alpha id") },
      { domain: "beta.test", project_id: must(ids.get("beta"), "beta id") },
    ]);

    // 1. Mixed multi-project envelope on ONE shared mailbox (primary + alias).
    f.s3.put("mix-one-box", mail(Buffer.from(xml("mix1")), "mix1.xml"));
    expect(await f.notify("mix-one-box", ["dmarc@alpha.test", "mixed@beta.test"])).toBe(200);
    await f.wait(() => !f.s3.has("mix-one-box"));

    // 2. Mixed multi-project envelope across TWO different mailboxes.
    f.s3.put("mix-two-boxes", mail(Buffer.from(xml("mix2")), "mix2.xml"));
    expect(await f.notify("mix-two-boxes", ["dmarc@alpha.test", "dmarc@beta.test"])).toBe(200);
    await f.wait(() => !f.s3.has("mix-two-boxes"));

    // 3. Swept (uncertain) report -> owner-only even though To names mapped alpha.test.
    // The object is gone before the delete has answered: a step of the clock then would cut it.
    await f.settled();
    f.clock.advance(90 * minute);
    f.s3.put(
      "swept-report",
      mail(gzipSync(xml("swept-shared")), "swept.xml.gz").replace(
        "To: " + team,
        "To: dmarc@alpha.test",
      ),
      80,
    );
    f.clock.advance(6 * minute);
    await f.wait(() => !f.s3.has("swept-report"));

    expect((await f.summary()).unread).toBe(0);
    expect(f.inboxFiles()).toHaveLength(0);
    expect(f.pushCount()).toBe(0);
    expect(await f.projectStats("alpha.test")).toMatchObject({ total: 0, failed: 0 });
    expect(await f.projectStats("beta.test")).toMatchObject({ total: 0, failed: 0 });
    expect(await f.ownerStats()).toMatchObject({ total: 3, failed: 0 });

    // Ordinary mail & non-DMARC XML/ZIP still deliver normally on shared Inbox.
    const invoiceZip = Buffer.from(
      "UEsDBBQAAAAIANJmnV00il6eCgAAAAgAAAALAAAAaW52b2ljZS5wZGZTDXBx0zXUMwUAUEsBAhQDFAAAAAgA0madXTSKXp4KAAAACAAAAAsAAAAAAAAAAAAAAIABAAAAAGludm9pY2UucGRmUEsFBgAAAAABAAEAOQAAADMAAAAAAA==",
      "base64",
    );
    f.s3.put("ordinary-msg", message("shared-ordinary").replace(team, "dmarc@alpha.test"));
    f.s3.put("ordinary-xml", mail(Buffer.from("<invoice/>"), "invoice.xml", "DMARC discussion"));
    f.s3.put(
      "ordinary-zip",
      mail(invoiceZip, "invoice.zip", "Report domain: alpha.test Submitter: mx.test Report-ID: 1"),
    );
    for (const id of ["ordinary-msg", "ordinary-xml", "ordinary-zip"]) {
      expect(await f.notify(id, ["dmarc@alpha.test"])).toBe(200);
      await f.wait(() => !f.s3.has(id));
    }
    expect((await f.summary()).unread).toBe(3);
    expect(f.inboxFiles().length).toBeGreaterThan(0);
    expect(await f.ownerStats()).toMatchObject({ total: 3, failed: 0 });

    // Retained report on shared Inbox skips repair and expires without creating a mailbox copy.
    expect((await f.live.call("PUT", "/api/instance/settings/inbox.s3_keep_days", 1)).status).toBe(
      200,
    );
    const kept = "/api/instance/inbox/kept";
    const listKept = async () =>
      (
        await readJson<{ data: Array<{ repair: { status: string; skipped: number } | null }> }>(
          await f.live.call("GET", kept),
        )
      ).data;
    f.s3.put("shared-kept", mail(Buffer.from(xml("shared-kept")), "kept.xml"));
    expect(await f.notify("shared-kept", ["dmarc@alpha.test"])).toBe(200);
    await f.wait(async () => (await listKept()).length === 1);
    expect((await f.live.call("POST", kept + "/reingest")).status).toBe(202);
    await f.wait(async () => (await listKept())[0]?.repair?.status === "complete");
    expect((await listKept())[0]?.repair?.skipped).toBe(1);
    f.clock.advance(1441 * minute);
    await f.wait(() => !f.s3.has("shared-kept"));
    expect((await f.summary()).unread).toBe(3);
    expect(await f.projectStats("alpha.test")).toMatchObject({ total: 1, failed: 0 });
    expect(await f.ownerStats()).toMatchObject({ total: 4, failed: 0 });
  } finally {
    await f.close();
  }
});
