import { constants, Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { entries } from "@/backup/inbox";
import { writeTransaction } from "@/db/transaction";
import { localAddress } from "@/inbox/native-sender";
import { readEvidence, recordEvidence, recordNativeEvidence } from "@/inbox/evidence";
import type { Evidence } from "@/inbox/evidence";
import {
  check,
  directory,
  mailDirectory,
  transferFile,
  verifyMime,
  flushDirectory,
} from "@/inbox/migration-files";
import { Threading } from "@/inbox/threading";
import { must } from "@/invariant";
import { domainSnapshot } from "@/projects/domains";
import { INSTANCE_DATABASE, PROJECT_DATABASE, PROJECTS, projectDirectory } from "@/projects/layout";
import { registeredSlugs, SLUG_PATTERN } from "@/projects/registry";

interface Input {
  original: string;
  staged: string;
  progress: string;
  plan: { projects: ReadonlyArray<{ slug: string }> };
}
type Classify = (slug: string, uuid: string) => Evidence;
type Row = Record<string, string | bigint | null>;
const tables = [
  "mailboxes",
  "addresses",
  "address_changes",
  "threads",
  "messages",
  "replays",
  "deleted",
  "attachments",
  "removed_attachments",
  "contacts",
  "refs",
  "import_jobs",
  "imap_folders",
  "imap_retry",
  "filter_hits",
] as const;
type Table = (typeof tables)[number];
/** What project schemas from 43 up to the current one may still lack: a table, or two columns. */
const isLater = (source: Database, table: Table) =>
  table === "filter_hits" && !source.query("PRAGMA table_info(inbox_filter_hits)").get();
const trustFlags = new Set(["trusted_manual", "trusted_derived"]);
const lacksTrust = (source: Database) =>
  !source
    .query("SELECT 1 FROM pragma_table_info('inbox_contacts') WHERE name='trusted_derived'")
    .get();
type Pass = Table | "merges" | "links" | "evidence" | "summaries";
const references: ReadonlyMap<string, Table> = new Map<string, Table>([
  ["mailbox_id", "mailboxes"],
  ["thread_id", "threads"],
  ["merged_into", "threads"],
  ["message_id", "messages"],
  ["source_message_id", "messages"],
  ["resend_draft_id", "messages"],
  ["folder_id", "imap_folders"],
]);
function integer(value: unknown) {
  check(typeof value === "bigint");
  return value;
}
function string(value: unknown) {
  check(typeof value === "string");
  return value;
}
// Bun takes either SQLite URI flags or the safeIntegers option. Apply the
// latter per statement so immutable WAL reads neither round IDs nor create sidecars.
class Snapshot extends Database {
  override query<T, P extends SQLQueryBindings | Array<SQLQueryBindings>>(sql: string) {
    return super.query<T, P>(sql).safeIntegers(true);
  }
}
export function originalDatabase(path: string) {
  check(
    lstatSync(path).isFile() &&
      !lstatSync(path + "-wal", { throwIfNoEntry: false })?.size &&
      !lstatSync(path + "-journal", { throwIfNoEntry: false })?.size,
  );
  return new Snapshot(
    pathToFileURL(path).href + "?immutable=1",
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
}
function value(db: Database, sql: string) {
  return integer(db.query<{ n: bigint }, []>(sql).get()?.n);
}
function integrity(db: Database) {
  check(
    db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check ===
      "ok" && !db.query("PRAGMA foreign_key_check").get(),
  );
}
function compare(db: Database, sql: string, params: Array<string | bigint>, expected: Row) {
  check(isDeepStrictEqual(db.query(sql).get(...params), expected));
}
function verifyFacts(db: Database, id: bigint, uuid: string, facts: Evidence) {
  check(isDeepStrictEqual(readEvidence(db, uuid), { state: facts.state, sources: [facts] }));
  const matches = new Map<string, string>();
  for (const { recipient } of facts.matches) {
    const match = localAddress(recipient);
    if (match) {
      matches.set(match.address, match.domain);
    }
  }
  for (const { address, domain } of db
    .query<{ address: string; domain: string }, [bigint]>(
      "SELECT address,domain FROM inbox_matches WHERE message_id=?",
    )
    .iterate(id)) {
    check(matches.get(address) === domain && matches.delete(address));
  }
  check(!matches.size);
}

// The input is checkpointed and locked by the generation runner. Only the sibling and
// its private journal participate in the rollback-journal super-journal transaction.
function prepare(db: Database, input: Input, verify: boolean, slugs: Array<string>) {
  if (!verify) {
    check(
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE").get()?.journal_mode ===
        "delete",
    );
    db.run("PRAGMA synchronous=FULL");
  }
  db.run("PRAGMA foreign_keys=ON");
  db.run("ATTACH DATABASE ? AS progress", [
    verify ? pathToFileURL(input.progress).href + "?immutable=1" : input.progress,
  ]);
  if (!verify) {
    check(
      db.query<{ journal_mode: string }, []>("PRAGMA progress.journal_mode=DELETE").get()
        ?.journal_mode === "delete",
    );
    db.run("PRAGMA progress.synchronous=FULL");
    db.run(`CREATE TABLE IF NOT EXISTS progress.origins(slug TEXT PRIMARY KEY,origin TEXT UNIQUE);
 CREATE TABLE IF NOT EXISTS progress.cursor(slug TEXT,pass TEXT,key INTEGER,uuid TEXT,PRIMARY KEY(slug,pass));
 CREATE TABLE IF NOT EXISTS progress.copy_state(id INTEGER PRIMARY KEY,complete INTEGER)`);
  }
  const current = new Map(domainSnapshot(db).projects.map((p) => [p.slug, p.id]));
  if (!verify && !db.query("SELECT 1 FROM progress.copy_state").get()) {
    writeTransaction(db, () => {
      check(current.size === slugs.length);
      for (const slug of slugs) {
        db.query("INSERT INTO progress.origins VALUES(?,?)").run(
          slug,
          must(current.get(slug), "project identity"),
        );
      }
      db.run("INSERT INTO progress.copy_state VALUES(1,0)");
    });
  }
  const done = value(db, "SELECT complete AS n FROM progress.copy_state WHERE id=1") === 1n;
  check(!verify || done);
  const origins = new Map(
    db
      .query<{ slug: string; origin: string }, []>("SELECT * FROM progress.origins")
      .all()
      .map((row) => [row.slug, row.origin]),
  );
  check(origins.size === slugs.length);
  for (const slug of slugs) {
    check(
      origins.has(slug) &&
        (current.get(slug) === origins.get(slug) || (done && !current.has(slug))),
    );
  }
  return { origins, done };
}

interface Project {
  db: Database;
  source: Database;
  slug: string;
  origin: string;
  files: string;
  target: string;
  buffer: Buffer;
  verify: boolean;
  offsets: Map<Table, bigint>;
  classify: Classify;
}

function mapped(p: Project, table: Table, key: unknown) {
  const n = integer(key);
  check(n > 0n);
  const result = n + (p.offsets.get(table) ?? 0n);
  check(result <= 9_223_372_036_854_775_807n);
  return result;
}

function batches(p: Project, pass: Pass, table: Table, fields: string, visit: (row: Row) => void) {
  const { db, source, verify, slug } = p;
  const removed = table === "removed_attachments";
  const keys = removed ? "message_id,uuid" : "rowid";
  const query = source.query<
    Row,
    [bigint, string] | [bigint]
  >(`SELECT ${removed ? "message_id" : "rowid"} AS cursor,${fields}
 FROM inbox_${table} WHERE (${keys}) > ${removed ? "(?,?)" : "?"} ORDER BY ${keys} LIMIT 128`);
  const saved = verify
    ? null
    : db
        .query<{ key: bigint; uuid: string }, [string, string]>(
          "SELECT key,uuid FROM progress.cursor WHERE slug=? AND pass=?",
        )
        .get(slug, pass);
  let key = saved?.key ?? 0n,
    uuid = saved?.uuid ?? "";
  function page() {
    let count = 0;
    for (const row of removed ? query.iterate(key, uuid) : query.iterate(key)) {
      key = integer(row.cursor);
      if (removed) {
        uuid = string(row.uuid);
      }
      delete row.cursor;
      visit(row);
      count++;
    }
    if (!verify && count) {
      if (pass === "messages" || pass === "attachments") {
        flushDirectory(p.target);
      }
      db.query("INSERT OR REPLACE INTO progress.cursor VALUES(?,?,?,?)").run(slug, pass, key, uuid);
    }
    return count;
  }
  let more = true;
  while (more) {
    more = (verify ? page() : writeTransaction(db, page)) === 128;
  }
}

function mailbox(p: Project, id: bigint, isDefault: boolean) {
  const { db, origin, slug } = p;
  if (p.verify) {
    compare(db, "SELECT origin,slug FROM inbox_mailbox_origins WHERE mailbox_id=?", [id], {
      origin,
      slug,
    });
    if (isDefault) {
      compare(db, "SELECT mailbox_id FROM inbox_origin_defaults WHERE origin=?", [origin], {
        mailbox_id: id,
      });
    }
  } else {
    db.run("INSERT INTO inbox_mailbox_origins(mailbox_id,origin,slug) VALUES(?,?,?)", [
      id,
      origin,
      slug,
    ]);
    if (isDefault) {
      db.run("INSERT INTO inbox_origin_defaults(origin,mailbox_id) VALUES(?,?)", [origin, id]);
    }
  }
}

function transfer(p: Project, table: Table) {
  const { db, source, verify } = p;
  const name = "inbox_" + table;
  const columns = source
    .query<{ name: string }, []>(`PRAGMA table_info(${name})`)
    .all()
    .map((c) => c.name);
  const expected = db
    .query<{ name: string }, []>(`PRAGMA main.table_info(${name})`)
    .all()
    .map((c) => c.name)
    .filter(
      (c) =>
        c !== "replay_id" && !(table === "contacts" && trustFlags.has(c) && !columns.includes(c)),
    );
  check(
    columns.length &&
      columns.every((c) => /^[a-z_]+[0-9]*$/.test(c)) &&
      isDeepStrictEqual(columns, expected),
  );
  const removed = table === "removed_attachments";
  const id = removed
    ? "message_id"
    : table === "imap_retry"
      ? "position"
      : table === "replays"
        ? "replay_id"
        : columns.includes("id")
          ? "id"
          : "rowid";
  const fields =
    columns.join(",") + (id === "rowid" || id === "replay_id" ? ",rowid AS " + id : "");
  if (id === "rowid" || id === "replay_id") {
    columns.push(id);
  }
  const insert = `INSERT INTO ${name}(${columns.join(",")}) VALUES(${columns.map(() => "?")})`;
  const find = `SELECT ${columns.join(",")} FROM ${name} WHERE ${id}=?${removed ? " AND uuid=?" : ""}`;
  // Recompute derived fields independently on a temporary row. A cached draft
  // snippet can legitimately be stale in the original generation.
  const rebuild = verify && table === "threads";
  if (rebuild) {
    db.run("CREATE TEMP TABLE inbox_threads AS SELECT * FROM main.inbox_threads WHERE 0");
  }
  batches(p, table, table, fields, (row) => {
    let mailboxDefault = false;
    const key = mapped(p, removed ? "messages" : table, row[id]);
    for (const column of columns) {
      const ref = references.get(column);
      if (ref && row[column] !== null) {
        row[column] = mapped(p, ref, row[column]);
      }
    }
    row[id] = key;
    if (table === "mailboxes") {
      mailboxDefault = integer(row.is_default) === 1n;
      row.is_default = 0n;
    }
    if (table === "messages" && row.raw_file === null) {
      check(row.status === "draft" && row.raw_size === 0n);
    }
    if (table === "messages" && row.raw_file !== null) {
      row.raw_file = transferFile(
        p.files,
        p.target,
        p.origin,
        "raw",
        string(row.raw_file),
        string(row.raw_file_sha256),
        integer(row.raw_size),
        verify,
        p.buffer,
      );
    }
    if (table === "attachments") {
      row.file = transferFile(
        p.files,
        p.target,
        p.origin,
        "part",
        string(row.file),
        string(row.sha256),
        integer(row.size),
        verify,
        p.buffer,
      );
    }
    if (verify) {
      if (rebuild) {
        db.query(insert).run(...columns.map((c) => row[c] ?? null));
        if (row.merged_into === null) {
          new Threading(db).refresh(key, string(row.updated_at));
        }
        const expected = must(
          db.query<Row, [bigint]>("SELECT * FROM temp.inbox_threads WHERE id=?").get(key),
          "summary",
        );
        compare(db, "SELECT * FROM main.inbox_threads WHERE id=?", [key], expected);
        db.run("DELETE FROM temp.inbox_threads");
      } else {
        compare(db, find, removed ? [key, string(row.uuid)] : [key], row);
      }
    } else {
      if (table === "threads") {
        row.merged_into = null;
      }
      if (table === "messages") {
        row.source_message_id = row.resend_draft_id = null;
      }
      db.query(insert).run(...columns.map((c) => row[c] ?? null));
    }
    if (table === "mailboxes") {
      mailbox(p, key, mailboxDefault);
    }
  });
  if (rebuild) {
    db.run("DROP TABLE temp.inbox_threads");
  }
}

function finishProject(p: Project) {
  const { db, verify } = p;
  if (!verify) {
    batches(p, "merges", "threads", "id,merged_into", (row) => {
      if (row.merged_into !== null) {
        db.query("UPDATE inbox_threads SET merged_into=? WHERE id=?").run(
          mapped(p, "threads", row.merged_into),
          mapped(p, "threads", row.id),
        );
      }
    });
    batches(p, "links", "messages", "id,source_message_id,resend_draft_id", (row) => {
      if (row.source_message_id !== null || row.resend_draft_id !== null) {
        const link = (key: unknown) => (key === null ? null : mapped(p, "messages", key));
        db.query("UPDATE inbox_messages SET source_message_id=?,resend_draft_id=? WHERE id=?").run(
          link(row.source_message_id),
          link(row.resend_draft_id),
          mapped(p, "messages", row.id),
        );
      }
    });
    const threading = new Threading(db);
    batches(p, "summaries", "threads", "id,merged_into,updated_at", (row) => {
      if (row.merged_into === null) {
        threading.refresh(mapped(p, "threads", row.id), string(row.updated_at));
      }
    });
  }
  batches(p, "evidence", "messages", "id,uuid", (row) => {
    const uuid = string(row.uuid);
    const facts = p.classify(p.slug, uuid);
    const id = mapped(p, "messages", row.id);
    if (facts.digest !== null) {
      const raw = must(
        db
          .query<{ raw_file: string; raw_size: bigint }, [bigint]>(
            "SELECT raw_file,raw_size FROM inbox_messages WHERE id=?",
          )
          .get(id),
        "original",
      );
      verifyMime(p.target, raw.raw_file, raw.raw_size, facts.digest);
    }
    if (verify) {
      verifyFacts(db, id, uuid, facts);
    } else {
      if (facts.origin === "native") {
        recordNativeEvidence(db, uuid);
      } else {
        recordEvidence(db, uuid, facts);
      }
    }
  });
}

// A contentless FTS integrity check accepts an internally consistent index
// pointing at the wrong documents. Re-tokenize the reconciled messages on each
// verification, including after a cleaning interruption. Compare positions too,
// since phrase and column searches can differ even with identical term counts.
function verifySearch(db: Database) {
  db.run(`PRAGMA temp_store=FILE;
 CREATE VIRTUAL TABLE temp.expected_search USING fts5(
 subject,sender,recipients,body,content='',tokenize='unicode61 remove_diacritics 2');
 INSERT INTO temp.expected_search(rowid,subject,sender,recipients,body)
 SELECT id,replace(replace(subject,'ł','l'),'Ł','L'),
 replace(replace(from_name||' '||from_address,'ł','l'),'Ł','L'),
 replace(replace((SELECT group_concat(value,' ') FROM json_tree(json_array(json(to_json),json(cc_json),json(bcc_json))) WHERE type='text'),'ł','l'),'Ł','L'),
 replace(replace(text_body,'ł','l'),'Ł','L')
 FROM main.inbox_messages ORDER BY id;
 CREATE VIRTUAL TABLE temp.expected_terms USING fts5vocab(temp,expected_search,instance);
 CREATE VIRTUAL TABLE temp.actual_terms USING fts5vocab(main,inbox_messages_fts,instance)`);
  type Posting = { term: string; doc: bigint; col: string; offset: bigint };
  const actual = db
    .query<Posting, []>("SELECT * FROM actual_terms ORDER BY term,doc,col,offset")
    .iterate();
  try {
    for (const wanted of db
      .query<Posting, []>("SELECT * FROM expected_terms ORDER BY term,doc,col,offset")
      .iterate()) {
      const next = actual.next();
      check(
        !next.done &&
          next.value.term === wanted.term &&
          next.value.doc === wanted.doc &&
          next.value.col === wanted.col &&
          next.value.offset === wanted.offset,
      );
    }
    check(actual.next().done);
  } finally {
    actual.return?.();
  }
}

function verifyInstance(db: Database, original: string) {
  const source = originalDatabase(join(original, INSTANCE_DATABASE));
  try {
    for (const [table, key] of [
      ["inbox_intake", "id"],
      ["inbox_repair_report", "id"],
      ["inbox_retired_addresses", "digest"],
      ["inbox_sweep_failure", "id"],
      ["push_vapid_key", "id"],
      ["push_subscriptions", "id"],
      ["push_outbox", "id"],
    ] as const) {
      const count = "SELECT count(*) AS n FROM " + table;
      check(value(source, count) === value(db, count));
      // The target is migrated to the latest schema, the source may predate it (0011
      // added inbox_intake.envelope_from): compare the source's columns on both sides.
      const columns = source
        .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
        .all()
        .map(({ name }) => `"${name.replaceAll('"', '""')}"`);
      const list = columns.join(",");
      for (const row of source.query<Row, []>(`SELECT ${list} FROM ${table}`).iterate()) {
        const keyValue = must(row[key], "instance key");
        compare(db, `SELECT ${list} FROM ${table} WHERE ${key}=?`, [keyValue], row);
        if (
          table === "inbox_intake" &&
          !columns.includes('"envelope_from"') &&
          db
            .query<{ name: string }, []>('PRAGMA table_info("inbox_intake")')
            .all()
            .some(({ name }) => name === "envelope_from")
        ) {
          // A row copied from before 0011 carries the empty default on the target.
          check(
            db
              .query<{ envelope_from: string }, [string | bigint]>(
                "SELECT envelope_from FROM inbox_intake WHERE id=?",
              )
              .get(keyValue)?.envelope_from === "",
          );
        }
      }
    }
  } finally {
    source.close();
  }
}

/** What migration 0047 (#400) gives the contacts of a project that went through it. */
/** Derived trust for the mailboxes of one source from before the trust flags, as migration 0047 earns it. */
function earnTrust(db: Database, origin: string) {
  db.run(
    `UPDATE inbox_contacts SET trusted_derived=1
    WHERE mailbox_id IN (SELECT mailbox_id FROM inbox_mailbox_origins WHERE origin=?) AND (mailbox_id,address) IN (
    SELECT m.mailbox_id,lower(trim(j.value->>'address')) FROM inbox_messages m,
    json_each(json_array(json(m.to_json),json(m.cc_json),json(m.bcc_json))) a,json_each(a.value) j
    WHERE m.direction='outbound' AND m.status IN ('sent','bounced')
    AND NOT EXISTS(SELECT 1 FROM json_each(json(m.refused_json)) r
      WHERE lower(trim(r.value->>'address'))=lower(trim(j.value->>'address')))
    UNION SELECT m.mailbox_id,lower(trim(m.from_address)) FROM inbox_messages m
    JOIN inbox_message_state s ON s.message_id=m.id
    WHERE m.direction='inbound' AND s.is_starred=1 AND s.folder<>'spam' AND s.spam_trash=0)`,
    [origin],
  );
}

function run(input: Input, classify: Classify, verify: boolean) {
  const { original, staged, plan, progress } = input;
  const slugs = plan.projects.map((p) => p.slug).sort();
  check(slugs.every((slug) => SLUG_PATTERN.test(slug)));
  directory(original);
  directory(staged);
  check(
    realpathSync(original) !== realpathSync(staged) &&
      dirname(realpathSync(original)) === dirname(realpathSync(staged)),
  );
  const registry = originalDatabase(join(original, INSTANCE_DATABASE));
  try {
    check(isDeepStrictEqual(registeredSlugs(registry), slugs));
  } finally {
    registry.close();
  }
  const dest = join(staged, INSTANCE_DATABASE);
  const stat = lstatSync(dest);
  const journal = lstatSync(progress, { throwIfNoEntry: false });
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      (!journal || (journal.isFile() && journal.nlink === 1)) &&
      (!verify || journal),
  );
  const parent = realpathSync(dirname(progress)) + "/";
  check(
    !parent.startsWith(realpathSync(original) + "/") &&
      !parent.startsWith(realpathSync(staged) + "/"),
  );
  if (!journal) {
    writeFileSync(progress, "", { flag: "wx", mode: 0o600 });
  }
  const db = verify
    ? originalDatabase(dest)
    : new Database(dest, {
        readwrite: true,
        strict: true,
        safeIntegers: true,
      });
  try {
    const { origins, done } = prepare(db, input, verify, slugs);
    if (!verify && done) {
      return;
    }
    const target = mailDirectory(staged, verify);
    const buffer = Buffer.alloc(128 * 1024);
    const offsets = new Map<Table, bigint>(),
      counts = new Map<Table, bigint>();
    let sends = 0n,
      revision = 0n,
      version = 0n,
      defaults = 0n;
    const untrusted: Array<string> = [];
    for (const slug of slugs) {
      directory(join(original, PROJECTS));
      const root = projectDirectory(original, slug);
      directory(root);
      const source = originalDatabase(join(root, PROJECT_DATABASE));
      try {
        integrity(source);
        const p = {
          db,
          source,
          slug,
          origin: must(origins.get(slug), "origin"),
          files: join(root, "inbox"),
          target,
          buffer,
          verify,
          offsets,
          classify,
        };
        const state = must(
          source.query<Row, []>("SELECT * FROM inbox_state WHERE id=1").get(),
          "state",
        );
        sends ||= integer(state.sends_mail);
        revision += integer(state.draft_revision);
        version += integer(state.version);
        defaults += value(source, "SELECT count(*) AS n FROM inbox_mailboxes WHERE is_default=1");
        if (lacksTrust(source)) {
          untrusted.push(p.origin);
        }
        const present = tables.filter((table) => !isLater(source, table));
        for (const table of present) {
          transfer(p, table);
          counts.set(
            table,
            (counts.get(table) ?? 0n) + value(source, `SELECT count(*) AS n FROM inbox_${table}`),
          );
        }
        finishProject(p);
        for (const table of present) {
          if (table !== "removed_attachments") {
            const last = value(source, `SELECT coalesce(max(rowid),0) AS n FROM inbox_${table}`);
            offsets.set(table, (offsets.get(table) ?? 0n) + last);
          }
        }
      } finally {
        source.close();
      }
    }
    const state = { sends_mail: sends, draft_revision: revision + 1n, version: version + 1n };
    if (!verify) {
      writeTransaction(db, () => {
        db.run(
          "UPDATE inbox_state SET sends_mail=?,draft_revision=?,version=? WHERE id=1",
          Object.values(state),
        );
        for (const origin of untrusted) {
          earnTrust(db, origin);
        }
        db.run("INSERT INTO inbox_messages_fts(inbox_messages_fts) VALUES('integrity-check')");
        db.run("UPDATE progress.copy_state SET complete=1");
      });
      return;
    }
    compare(db, "SELECT sends_mail,draft_revision,version FROM inbox_state WHERE id=1", [], state);
    for (const table of tables) {
      check(value(db, `SELECT count(*) AS n FROM inbox_${table}`) === (counts.get(table) ?? 0n));
    }
    check(value(db, "SELECT count(*) AS n FROM inbox_origin_defaults") === defaults);
    check(
      value(db, "SELECT count(*) AS n FROM inbox_messages_fts") === (counts.get("messages") ?? 0n),
    );
    check(
      !db
        .query(`SELECT 1 FROM inbox_messages m JOIN inbox_threads t ON t.id=m.thread_id
 LEFT JOIN inbox_message_state s ON s.message_id=m.id
 WHERE s.message_id IS NULL OR t.mailbox_id<>m.mailbox_id OR s.folder IS NOT t.folder OR s.trashed_at IS NOT t.trashed_at
 OR s.spam_trash IS NOT t.spam_trash OR s.is_starred IS NOT t.is_starred OR NOT EXISTS(SELECT 1 FROM inbox_messages_fts WHERE rowid=m.id) LIMIT 1`)
        .get(),
    );
    let files = 0n;
    for (const entry of entries(target)) {
      check(entry.isFile());
      files++;
    }
    check(
      files ===
        value(db, "SELECT count(raw_file) AS n FROM inbox_messages") +
          (counts.get("attachments") ?? 0n),
    );
    verifySearch(db);
    verifyInstance(db, original);
    integrity(db);
  } finally {
    db.close();
  }
}

export function createMigrationCopy(classify: Classify) {
  function verify(input: Input) {
    try {
      run(input, classify, true);
    } catch {
      throw new Error("Inbox migration verification failed");
    }
  }
  function copy(input: Input) {
    try {
      run(input, classify, false);
    } catch {
      throw new Error("Inbox migration copy failed");
    }
  }
  return { copy, verify };
}
