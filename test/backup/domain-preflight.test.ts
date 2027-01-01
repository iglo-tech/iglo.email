import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "@/db/connection";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { createDelivery } from "@/inbox/deliver";
import { InboxStore } from "@/inbox/store";
import { projectDirectory, PROJECT_DATABASE } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { temporaryDirectory, removeDirectory, runBackup } from "@/test/backup/fixture";
import { TestClock } from "@/test/server/fixture";

const exe = join(process.cwd(), "dist/iglo.email");
let base: string;
afterEach(() => removeDirectory(base));

async function fixture(version = 7, projectVersion = productionMigrations.length) {
  base = temporaryDirectory();
  const data = join(base, "live"),
    out = join(base, "private-backup");
  const clock = new TestClock();
  const db = openDatabase(data, "instance.db");
  runMigrations(db, data, clock, instanceMigrations.slice(0, version));
  const registry = createRegistry(db, clock);
  for (const slug of ["main", "other"]) {
    registry.add({ slug, name: slug, hostname: slug + ".external.test", primary: slug === "main" });
    const dir = projectDirectory(data, slug);
    const project = openDatabase(dir);
    runMigrations(project, dir, clock, productionMigrations.slice(0, projectVersion));
    const store = new InboxStore(project, dir, clock);
    await store.prepare();
    const mailbox = store.saveMailbox({
      address: slug + "@Local.test",
      aliases: [
        { address: "alias@BÜCHER.test", display_name: "Private" },
        { address: "second@local.test", display_name: "" },
      ],
      catch_all_domain: "catch.test",
    }).uuid;
    if (slug === "main") {
      const deliver = createDelivery(store);
      const sent = await store.createDraft({
        mailbox,
        from: "main@local.test",
        to: [],
        cc: [],
        bcc: [],
        subject: "Private",
        html: "",
      });
      await store.beginSend(
        sent.uuid,
        { revision: sent.revision, attachments: [] },
        "own@local.test",
        Buffer.from("Subject: Synthetic\r\n\r\nMail"),
      );
      store.settle(sent.uuid, { status: "sent" });
      store.endSend(sent.uuid);
      const primary = "main@local.test",
        alias = "alias@xn--bcher-kva.test";
      const aliases = store.mailboxFor(alias);
      expect(aliases?.mailbox).toBe(mailbox);
      const identities = [
        { address: alias, display_name: "" },
        { address: "second@local.test", display_name: "" },
        { address: "bad name@local.test", display_name: "" },
      ];
      const retired = "retired@hidden.test";
      store.saveMailbox(
        { aliases: [...identities, { address: retired, display_name: "" }] },
        mailbox,
      );
      for (const from of [alias, retired, "bad name@local.test", primary]) {
        const draft = await store.createDraft({
          mailbox,
          from,
          to: [],
          cc: [],
          bcc: [],
          subject: "Private",
          html: "",
        });
        if (from === primary) {
          project.run(
            "INSERT INTO inbox_replays(mailbox_id,source_key,message_id) SELECT mailbox_id,?,id FROM inbox_messages WHERE uuid=?",
            ["sha256:" + Bun.SHA256.hash("replay", "hex"), draft.uuid],
          );
        }
      }
      store.saveMailbox({ aliases: identities }, mailbox);
      for (const kind of [
        "signed",
        "repeat",
        "variant",
        "deleted",
        "multiple",
        "sweep",
        "upgraded",
        "unmatched",
        "different",
        "partial",
        "uncovered",
        "discarded",
        "unknown",
        "review",
        "scan",
        "pending",
        "import",
        "sent",
      ]) {
        const id = kind === "variant" || kind === "repeat" ? "signed" : kind;
        const trace = kind === "variant" ? "X-Transport: variant\r\n" : "";
        const raw = Buffer.from(
          trace +
            "From: sender@external.test\r\nTo: alias@xn--bcher-kva.test\r\nCc: user@hidden.test\r\nSubject: Private " +
            id +
            "\r\nMessage-ID: <" +
            id +
            "@external.test>\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=secret.txt\r\n\r\nprivate " +
            id +
            "\r\n--b--",
        );
        const imported = kind === "import" || kind === "sent";
        const result = await deliver(raw, {
          mailbox,
          imported,
          direction: kind === "sent" ? "outbound" : "inbound",
          starred: kind === "signed",
          ...(imported ? {} : { deliveredTo: primary }),
        });
        if (kind === "repeat" || kind === "variant") {
          expect(result.duplicate).toBe(true);
        }
        if (kind === "deleted") {
          store.patch({ uuids: [result.thread], folder: "trash" });
          await store.deleteThreads([result.thread]);
        }
        if (imported) {
          continue;
        }
        const served =
          kind === "variant"
            ? [alias]
            : id === "signed"
              ? [primary, "second@local.test", "main+tag@local.test"]
              : kind === "multiple"
                ? [primary, alias]
                : [primary];
        const at = clock.now().toISOString();
        const route = {
          remaining: kind === "partial" ? [alias] : [],
          review: kind === "review" ? [primary] : [],
          unknownReceipt: kind === "unknown",
          scanPending: kind === "scan",
          envelope:
            kind === "unmatched"
              ? [alias]
              : kind === "partial" || kind === "uncovered"
                ? [...served, alias]
                : served,
          sweptAt: kind === "sweep" || kind === "upgraded" ? at : null,
          hash: Bun.SHA256.hash(kind === "different" ? "different" : raw, "hex"),
          copies: [{ project: slug, mailbox, message: result.message, served }],
        };
        db.run(
          `INSERT INTO inbox_intake(ses_id,bucket,object_key,recipients_json,source,state,discarded,next_attempt_at,received_at,created_at,updated_at)
          VALUES(?,'private',?,?,?,?,?,?,?, ?,?)`,
          [
            kind,
            kind,
            JSON.stringify(route),
            kind === "sweep" ? "sweep" : "sns",
            kind === "pending" ? "pending" : kind === "discarded" ? "delivered" : "kept",
            kind === "discarded" ? 1 : 0,
            at,
            at,
            at,
            at,
          ],
        );
        if (kind === "signed") {
          await store.createDraft({
            mailbox,
            from: alias,
            to: [],
            cc: [],
            bcc: [],
            subject: "Private",
            html: "",
            reply_to_message: result.message,
          });
        }
      }
    }
    project.close();
  }
  registry.close();
  db.close();
  const result = await runBackup(exe, ["--data-dir", data, "--output", out]);
  expect(result.exitCode, result.stderr).toBe(0);
  return { data, out };
}

function snapshot() {
  return readdirSync(base, { recursive: true })
    .sort((a, b) => String(a).localeCompare(String(b)))
    .map((name) => {
      const file = join(base, String(name));
      const stat = statSync(file, { bigint: true });
      return [
        name,
        stat.mtimeNs,
        stat.ctimeNs,
        stat.isFile() ? Bun.SHA256.hash(readFileSync(file), "hex") : null,
      ];
    });
}
function run(path: string) {
  const before = snapshot();
  const result = Bun.spawnSync([exe, "inbox", "domain-preflight", "--backup", path], {
    cwd: base,
    env: { PATH: "" },
  });
  expect(snapshot()).toEqual(before);
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("offline inventory separates signed matches, compose identities and unresolved mail without writing", async () => {
  const { out } = await fixture();
  const result = run(out);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).not.toMatch(/@|external|hidden|private|secret|[a-f0-9]{8}-|[a-f0-9]{64}/i);
  expect(JSON.parse(result.stdout)).toMatchObject({
    unmatchedCopies: 0,
    projects: [
      {
        slug: "main",
        messages: 21,
        attachments: 15,
        starred: 1,
        crossDomainThreads: 1,
        intake: {
          linkedCopies: 14,
          duplicateCopies: 1,
          tombstonedCopies: 1,
          missingCopies: 0,
          sourceMismatches: 1,
          signedRecipients: 17,
          signedReceipts: 12,
          distinctOriginals: 13,
          sweepCopies: 1,
          upgradedCopies: 1,
        },
        domains: [
          { domain: "catch.test", catchAll: 1, messages: 0 },
          {
            domain: "local.test",
            mailboxes: 1,
            sent: 1,
            received: 1,
            attachments: 1,
            signedMatches: 10,
          },
          { domain: "xn--bcher-kva.test", aliases: 1, draft: 1, signedMatches: 1 },
        ],
        unresolved: {
          messages: 18,
          draft: 4,
          attachments: 14,
          sent: 1,
          reasons: {
            noRetainedCopy: 1,
            importedSent: 1,
            unverifiedOutbound: 4,
            multipleSignedDomains: 1,
            sweep: 1,
            snsAfterSweep: 1,
            incompleteReceipt: 7,
            unmatchedCopy: 1,
            sourceMismatch: 1,
          },
        },
      },
      {
        slug: "other",
        messages: 0,
        domains: [
          { domain: "catch.test" },
          { domain: "local.test", mailboxes: 1 },
          { domain: "xn--bcher-kva.test", aliases: 1 },
        ],
      },
    ],
  });
});

const reject = (path: string) => {
  const result = run(path);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    "Domain preflight failed. Supply a complete, sealed whole backup with compatible inbox schemas.\n",
  );
};

test("rejects live, partial, missing, WAL and incompatible inputs without changes or partial output", async () => {
  const { data, out } = await fixture();
  reject(data);
  reject(projectDirectory(out, "main"));
  reject(join(out, "private-path"));
  for (const version of [6, 9, 7]) {
    const instance = new Database(join(out, "instance.db"));
    instance.run("PRAGMA user_version=" + version);
    instance.close();
    if (version !== 7) {
      reject(out);
    }
  }
  expect(run(out).code).toBe(0);
  const legacy = new Database(join(out, "instance.db"));
  legacy.run(
    "UPDATE inbox_intake SET recipients_json=json_remove(recipients_json,'$.copies[0].project') WHERE ses_id='signed'",
  );
  legacy.close();
  reject(out);
  const repaired = new Database(join(out, "instance.db"));
  repaired.run(
    "UPDATE inbox_intake SET recipients_json=json_set(recipients_json,'$.copies[0].project','main') WHERE ses_id='signed'",
  );
  repaired.close();
  expect(run(out).code).toBe(0);
  const file = join(projectDirectory(out, "other"), PROJECT_DATABASE);
  const wildcard = new Database(file);
  wildcard.run(
    "UPDATE inbox_addresses SET address='a@*.example.org' WHERE address='second@local.test'",
  );
  wildcard.close();
  reject(out);
  const restored = new Database(file);
  restored.run(
    "UPDATE inbox_addresses SET address='second@local.test' WHERE address='a@*.example.org'",
  );
  restored.close();
  writeFileSync(file + "-wal", "private");
  reject(out);
  rmSync(file + "-wal");
  const mail = join(projectDirectory(out, "main"), "inbox");
  const part = join(mail, readdirSync(mail)[0]!);
  const bytes = readFileSync(part);
  rmSync(part);
  reject(out);
  writeFileSync(part, bytes);
  const db = new Database(file);
  db.run("PRAGMA journal_mode=WAL");
  db.close();
  reject(out);
  const older = new Database(file);
  older.run("PRAGMA journal_mode=DELETE");
  older.run("PRAGMA user_version=1");
  older.close();
  reject(out);
  rmSync(file);
  reject(out);
});

for (const version of Array.from({ length: instanceMigrations.length - 7 }, (_, i) => i + 8)) {
  test("legacy project mail remains visible on unmarked instance schema " + version, async () => {
    const { out } = await fixture(version);
    if (version >= 13) {
      // Sender rules belong to the instance in either mode, so they say nothing about a cutover.
      const instance = new Database(join(out, "instance.db"));
      instance.run(
        "INSERT INTO inbox_sender_blocks(scope_kind,kind,value,created_at) VALUES('instance','domain','blocked.example','2026')",
      );
      instance.close();
    }
    const report = run(out);
    expect(report.code).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      projects: [
        { slug: "main", messages: 21 },
        { slug: "other", messages: 0 },
      ],
    });
    if (version >= 9) {
      const instance = new Database(join(out, "instance.db"));
      instance.run("INSERT INTO inbox_generation(id,generation) VALUES(1,'private-generation')");
      instance.close();
      reject(out);
    }
  });
}

test("accepts legacy v2.9.0 project schema 43 with instance schema 9 and refuses <43 or ahead", async () => {
  const { out } = await fixture(9, 43);
  const report = run(out);
  expect(report.stderr).toBe("");
  expect(report.code).toBe(0);
  expect(JSON.parse(report.stdout)).toMatchObject({
    projects: [
      { slug: "main", messages: 21 },
      { slug: "other", messages: 0 },
    ],
  });
  const file = join(projectDirectory(out, "other"), PROJECT_DATABASE);
  for (const bad of [42, productionMigrations.length + 1]) {
    const db = new Database(file);
    db.run("PRAGMA user_version=" + bad);
    db.close();
    reject(out);
  }
});
