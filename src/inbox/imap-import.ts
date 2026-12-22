import type { Database } from "bun:sqlite";
import { checkpoints } from "@/inbox/imap-checkpoints";
import { must } from "@/invariant";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import type { ImapFlow } from "imapflow";
import type { Clock } from "@/clock";
import type { createDelivery } from "@/inbox/deliver";
import { MAX_RAW } from "@/inbox/mime";
import type { ImapImportInput, ImportFolder } from "@/inbox/types";
import { blockedAddress } from "@/webhooks/address";

export interface Progress {
  folders: Array<ImportFolder>;
  skipped_folders: Array<string>;
  skipped: number;
  imported: number;
  duplicates: number;
  failed: number;
  failures: Array<{ folder: string; uid: number; reason: string }>;
}

const rank = (folder: SourceFolder) =>
  folder.skip ? 4 : folder.inbox ? 0 : folder.sent ? 1 : folder.all ? 3 : 2;
async function folders(client: ImapFlow, input: ImapImportInput) {
  const { specialUse } = await import("imapflow/lib/special-use.js");
  const result = [];
  for (const item of await client.list()) {
    const flags = Array.from(item.flags, (f) => f.toLowerCase());
    if (flags.includes(String.raw`\noselect`) || flags.includes(String.raw`\nonexistent`)) {
      continue;
    }
    const use =
      flags.find((f) => /^\\(sent|junk|drafts|trash|archive|all|allmail|spam|inbox)$/.test(f)) ??
      specialUse(false, item).flag?.toLowerCase() ??
      item.specialUse?.toLowerCase();
    const discarded =
      use === String.raw`\junk` || use === String.raw`\spam` || use === String.raw`\trash`;
    const skip = discarded
      ? "Move messages you want to keep to another folder and run the import again."
      : use === String.raw`\drafts` && !input.include?.includes("drafts")
        ? "Include drafts to import this folder."
        : "";
    result.push({
      name: item.path,
      skip,
      all:
        use === String.raw`\all` ||
        use === String.raw`\allmail` ||
        (!use && item.name.toLowerCase() === "all mail"),
      inbox: use === String.raw`\inbox` || (!use && item.path.toLowerCase() === "inbox"),
      sent: use === String.raw`\sent`,
    });
  }
  return result.sort((a, b) => rank(a) - rank(b));
}

export class ImportDownloads {
  private active = 0;
  private readonly queue = new Set<() => void>();
  async run<T>(signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted();
    if (this.active >= 2) {
      const ready = Promise.withResolvers<void>();
      const cancel = () => {
        if (this.queue.delete(ready.resolve)) {
          ready.reject(new Error("Cancelled"));
        }
      };
      this.queue.add(ready.resolve);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await ready.promise;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } else {
      this.active++;
    }
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const next = this.queue.values().next();
      if (next.done) {
        this.active--;
      } else {
        this.queue.delete(next.value);
        next.value();
      }
    }
  }
}

interface Options {
  db: Database;
  ca?: Buffer;
  downloads: ImportDownloads;
  clock: Clock;
  signal: AbortSignal;
  blockPrivate: () => boolean;
  deliver: ReturnType<typeof createDelivery>;
  save: (progress: Progress) => void;
}

async function resolve(host: string, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  const stop = () => cancelled.reject(new Error("Import stopped"));
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([lookup(host, { all: true }), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

interface SourceFolder {
  name: string;
  inbox: boolean;
  sent: boolean;
  skip: string;
  all: boolean;
}

type Markers = { flags?: Set<string> | undefined; labels?: Set<string> | undefined };
function destination(input: ImapImportInput, folder: SourceFolder, ...rows: Array<Markers>) {
  const markers = new Set(
    rows
      .flatMap((row) => [...(row.flags ?? []), ...(row.labels ?? [])])
      .map((m) => m.toLowerCase()),
  );
  if (
    [String.raw`\trash`, String.raw`\deleted`, String.raw`\spam`, String.raw`\junk`, "$junk"].some(
      (v) => markers.has(v),
    )
  ) {
    return;
  }
  if (markers.has(String.raw`\draft`)) {
    return input.include?.includes("drafts") ? { sent: false, inbox: false } : undefined;
  }
  return {
    sent: folder.sent || (folder.all && markers.has(String.raw`\sent`)),
    inbox: folder.inbox || (folder.all && markers.has(String.raw`\inbox`)),
  };
}

const refusedAll = new Error("Commands refused");
function refused(error: unknown) {
  return (
    error instanceof Error &&
    "responseStatus" in error &&
    error.responseStatus === "NO" &&
    !limited(error)
  );
}
const localFailure = new Error("Local storage failure");
function limited(error: unknown, login = false) {
  if (!(error instanceof Error)) {
    return false;
  }

  const details = [
    "reason" in error && error.reason,
    error.message,
    "response" in error && error.response,
    "responseText" in error && error.responseText,
    "serverResponseCode" in error && error.serverResponseCode,
    "code" in error && error.code,
  ].join(" ");
  if (login && /\b(inuse|serverbug)\b/i.test(details)) {
    return true;
  }
  return /\b(limits?|overquota|unavailable|ethrottle|quota|throttl\w*)\b|too many|rate limit|try again later/i.test(
    details,
  );
}

async function timed<T>(client: ImapFlow, clock: Clock, work: () => Promise<T>) {
  const deadline = new AbortController();
  async function watch() {
    let bytes = client.stats().received;
    while (!deadline.signal.aborted) {
      await clock.sleep(30_000, deadline.signal);
      if (deadline.signal.aborted) {
        return;
      }
      const current = client.stats().received;
      if (bytes === current) {
        client.close();
        return;
      }
      bytes = current;
    }
  }
  void watch().catch(() => {});
  try {
    return await work();
  } finally {
    deadline.abort();
  }
}

async function checkAvailability(client: ImapFlow, clock: Clock) {
  const probe = await timed(client, clock, () => client.search({ seq: "1" }, { uid: true })).catch(
    (error: unknown) => {
      if (refused(error)) {
        throw refusedAll;
      }
      throw error;
    },
  );
  if (!probe) {
    throw refusedAll;
  }
}

async function copy(
  client: ImapFlow,
  folder: SourceFolder,
  input: ImapImportInput,
  uid: number,
  size: number | undefined,
  row: Markers,
  options: Options,
) {
  if (size !== undefined && size > MAX_RAW) {
    return "Message exceeds 40 MiB";
  }
  const msg = await timed(client, options.clock, () =>
    client.fetchOne(
      String(uid),
      {
        source: { maxLength: MAX_RAW + 1 },
        flags: true,
        labels: true,
        internalDate: true,
        uid: true,
      },
      { uid: true },
    ),
  );
  if (!msg || msg.uid !== uid || !msg.source?.length) {
    if (!client.usable) {
      throw new Error("Disconnected");
    }
    return "Source unavailable";
  }
  if (msg.source.length > MAX_RAW) {
    return "Message exceeds 40 MiB";
  }
  options.signal.throwIfAborted();
  const target = destination(input, folder, row, msg);
  if (!target) {
    return "skipped";
  }
  const result = await options
    .deliver(msg.source, {
      mailbox: input.mailbox,
      imported: true,
      direction: target.sent ? "outbound" : "inbound",
      folder: target.inbox ? "inbox" : "archive",
      read: msg.flags?.has(String.raw`\Seen`) ?? false,
      starred: msg.flags?.has(String.raw`\Flagged`) ?? false,
      receivedAt:
        msg.internalDate && typeof msg.internalDate !== "string"
          ? msg.internalDate
          : options.clock.now(),
    })
    .catch(() => {
      throw localFailure;
    });
  return result.duplicate ? "duplicates" : "imported";
}

async function metadata(client: ImapFlow, start: number, end: number, all: boolean) {
  const fields = { uid: true, size: true, flags: all, labels: all };
  type Rows = Awaited<ReturnType<ImapFlow["fetchAll"]>>;
  async function range(first: number, last: number): Promise<Rows> {
    try {
      return await client.fetchAll(first + ":" + last, fields);
    } catch (error) {
      if (!client.usable || !refused(error)) {
        throw error;
      }
      if (first === last) {
        return [];
      }
      const mid = Math.floor((first + last) / 2);
      return [...(await range(first, mid)), ...(await range(mid + 1, last))];
    }
  }
  const rows = await range(start, end);
  const bySequence = new Map<number, (typeof rows)[number]>();
  for (const row of rows) {
    if (!row.uid || row.seq < start || row.seq > end) {
      continue;
    }
    const previous = bySequence.get(row.seq);
    if (previous && previous.uid !== row.uid) {
      throw new Error("Conflicting UIDs");
    }
    bySequence.set(row.seq, { ...previous, ...row });
  }
  const result = [];
  let previous = 0;
  for (let seq = start; seq <= end; seq++) {
    const row =
      bySequence.get(seq) ??
      (await client.fetchOne(String(seq), fields).catch((error: unknown) => {
        if (client.usable && refused(error)) {
          return false as const;
        }
        throw error;
      }));
    let uid: number;
    if (row && row.seq === seq && row.uid) {
      uid = row.uid;
    } else {
      // Sequence numbers are not UIDs. Even a permanent FETCH omission needs a real UID.
      const ids = await client.search({ seq: String(seq) }, { uid: true });
      if (!ids || ids.length !== 1 || !ids[0]) {
        throw new Error("Missing IMAP UID");
      }
      uid = ids[0];
    }
    if (uid <= previous || !client.usable) {
      throw new Error("Invalid UID list");
    }
    previous = uid;
    result.push({
      uid,
      row,
      missing: !row || row.seq !== seq || !row.uid,
    });
  }
  return result;
}

// A collision only evicts a cache entry. Full IDs must match to skip a source.
class GmailIds {
  private slots?: BigUint64Array;
  lookup(value: string | undefined) {
    if (!value || !/^[1-9]\d{0,19}$/.test(value)) {
      return;
    }
    const id = BigInt(value);
    if (id > 0xff_ff_ff_ff_ff_ff_ff_ffn) {
      return;
    }
    const slots = (this.slots ??= new BigUint64Array(262_139));
    const index = Number(id % BigInt(slots.length));
    return {
      known: slots[index] === id,
      remember() {
        slots[index] = id;
      },
    };
  }
}

async function processMessage(
  client: ImapFlow,
  folder: SourceFolder,
  input: ImapImportInput,
  item: Awaited<ReturnType<typeof metadata>>[number],
  seen: GmailIds,
  options: Options,
) {
  const { uid, row, missing } = item;
  if (missing || !row) {
    return "Metadata unavailable";
  }
  if (!destination(input, folder, row)) {
    return "skipped";
  }
  const entry = client.capabilities.has("X-GM-EXT-1") ? seen.lookup(row.emailId) : undefined;
  if (entry?.known) {
    return "duplicates";
  }
  const outcome = await options.downloads.run(options.signal, () =>
    copy(client, folder, input, uid, row.size, row, options),
  );
  if (!folder.all && (outcome === "imported" || outcome === "duplicates")) {
    entry?.remember();
  }
  return outcome;
}

async function newConnection(input: ImapImportInput, options: Options, retries: number) {
  const { signal } = options;
  const addresses = await resolve(input.host, signal);
  signal.throwIfAborted();
  if (
    !addresses.length ||
    (options.blockPrivate() && addresses.some((a) => blockedAddress(a.address)))
  ) {
    return null;
  }
  const address = must(addresses[retries % addresses.length], "IMAP address");
  const { ImapFlow } = await import("imapflow");
  signal.throwIfAborted();
  return new ImapFlow({
    host: address.address,
    servername: isIP(input.host) ? undefined : input.host,
    port: input.port ?? 993,
    secure: true,
    tls: { rejectUnauthorized: true, ca: options.ca },
    auth: { user: input.username, pass: input.password },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    maxLiteralSize: MAX_RAW + 1,
    maxResponseSize: MAX_RAW + 1024 * 1024,
    socketTimeout: 30 * 60_000,
  });
}

export async function importImap(input: ImapImportInput, options: Options) {
  const { signal, clock, save } = options;
  let checkpoint = 0;
  let cursor: ReturnType<typeof checkpoints> | undefined;
  const outstanding = new Set<number>();
  let refusals = 0,
    disconnects = 0;
  const throttle = "IMAP server is limiting requests. Run the import again later.";
  function persist() {
    try {
      cursor?.flush();
      save(state);
    } catch {
      throw localFailure;
    }
  }
  const seen = new GmailIds();
  const state: Progress = {
    folders: [],
    skipped_folders: [],
    skipped: 0,
    imported: 0,
    duplicates: 0,
    failed: 0,
    failures: [],
  };
  let plan: Array<SourceFolder> | undefined;
  let index = 0,
    lastUid = 0,
    retries = 0,
    validity: bigint | undefined;
  function finishUid(uid: number, outcome: string, known = false) {
    const progress = must(state.folders[index], "progress");
    const settled = outcome === "imported" || outcome === "duplicates";
    if (settled || outcome === "skipped") {
      state[outcome]++;
    } else {
      state.failed++;
      if (state.failures.length < 100) {
        state.failures.push({ folder: progress.name, uid, reason: outcome });
      }
    }
    const processed = progress.processed + 1;
    state.folders[index] = {
      ...progress,
      processed,
      total: Math.max(progress.total ?? 0, processed),
    };
    outstanding.delete(uid);
    lastUid = uid;
    retries = 0;
    const time = clock.now().getTime();
    try {
      if (!known) {
        cursor?.record(uid, settled);
      }
      if (time >= checkpoint || processed === progress.total) {
        persist();
        checkpoint = time + 1000;
      }
    } catch {
      throw localFailure;
    }
  }
  function nextFolder(error?: string) {
    if (error) {
      for (const uid of outstanding) {
        finishUid(uid, "Unable to verify source UID");
      }
      state.folders[index] = { ...must(state.folders[index], "folder"), error };
    }
    persist();
    cursor = undefined;
    validity = undefined;
    lastUid = 0;
    retries = 0;
    index++;
  }
  while (!signal.aborted) {
    let active = 0,
      readingFolder = false;
    let client: ImapFlow | undefined;
    const close = () => client?.close();
    try {
      const connection = await newConnection(input, options, retries);
      if (!connection) {
        return "IMAP address refused";
      }
      client = connection;
      client.on("error", close);
      signal.addEventListener("abort", close, { once: true });
      // Sequence numbers shift after EXPUNGE. Reopen and resume by UID instead of skipping a row.
      client.on("expunge", close);

      await timed(connection, clock, () => connection.connect());
      if (!plan) {
        plan = await timed(connection, clock, () => folders(connection, input));
        if (!plan.length) {
          return "No selectable IMAP folders";
        }
        state.folders = plan.map(({ name, skip }) => {
          const progress = {
            name: name.replaceAll(input.password, "[hidden]"),
            total: null,
            processed: 0,
          };
          if (!skip) {
            return progress;
          }
          state.skipped_folders.push(progress.name);
          return { ...progress, skip_reason: skip };
        });
        persist();
      }
      readingFolder = true;
      while (index < plan.length) {
        const folder = must(plan[index], "folder");
        const progress = must(state.folders[index], "progress");
        const box = await timed(connection, clock, () =>
          connection.mailboxOpen(folder.name, { readOnly: true }),
        );
        if (folder.skip) {
          state.folders[index] = { ...progress, total: box.exists };
          nextFolder();
          continue;
        }
        if (!box.uidValidity || (validity !== undefined && box.uidValidity !== validity)) {
          nextFolder("Mailbox changed. Run the import again.");
          continue;
        }
        validity = box.uidValidity;
        try {
          cursor ??= checkpoints(options.db, input, folder.name, validity, box.uidNext);
        } catch {
          throw localFailure;
        }
        const count = box.exists;
        state.folders[index] = { ...progress, total: Math.max(count, progress.total ?? 0) };
        persist();
        for (let seq = 1; seq <= count; seq += 256) {
          const batch = await timed(connection, clock, () =>
            metadata(connection, seq, Math.min(count, seq + 255), folder.all),
          );
          for (const item of batch) {
            if (item.uid > lastUid) {
              outstanding.add(item.uid);
            }
          }
          for (const item of batch) {
            const { uid } = item;
            if (uid <= lastUid) {
              continue;
            }
            signal.throwIfAborted();
            for (const known of outstanding) {
              if (known >= uid) {
                break;
              }
              finishUid(known, "Gone at source");
            }
            active = uid;
            let known: boolean;
            try {
              known = cursor.known(uid);
            } catch {
              throw localFailure;
            }
            const outcome = known
              ? "duplicates"
              : await processMessage(connection, folder, input, item, seen, options).catch(
                  (error: unknown) => {
                    if (!connection.usable || !refused(error)) {
                      throw error;
                    }
                    return "Server refused message";
                  },
                );
            if (outcome === "Server refused message") {
              if (++refusals === 4) {
                await checkAvailability(connection, clock);
                refusals = 0;
              }
            } else if (!known) {
              refusals = 0;
              if (outcome === "imported" || outcome === "duplicates") {
                disconnects = 0;
              }
            }
            finishUid(uid, outcome, known);
            active = 0;
          }
        }
        if (!connection.usable) {
          throw new Error("Disconnected");
        }
        for (const uid of outstanding) {
          finishUid(uid, "Gone at source");
        }
        const final = must(state.folders[index], "folder");
        nextFolder(
          final.processed === final.total ? undefined : "Mailbox changed. Run the import again.",
        );
      }
      return state.folders.some((f) => f.error) ? "Some folders could not be imported" : "";
    } catch (error) {
      if (signal.aborted) {
        break;
      }
      if (error === localFailure) {
        return "Local delivery or storage failed. Check storage and run the import again.";
      }
      if (error === refusedAll) {
        return throttle;
      }
      const limit = limited(error, !readingFolder);
      if (active && !client?.usable && ++disconnects > 4) {
        return throttle;
      }
      if (
        !limit &&
        error instanceof Error &&
        "authenticationFailed" in error &&
        error.authenticationFailed
      ) {
        return "IMAP authentication failed";
      }
      if (retries >= 3) {
        if (limit) {
          return throttle;
        }
        if (!readingFolder) {
          return "IMAP connection failed";
        }
        if (active) {
          finishUid(active, "Source download failed");
        } else {
          nextFolder("Unable to read folder");
        }
        continue;
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
      cursor?.flush();
    }
    await clock.sleep(1000 * 2 ** retries++, signal);
  }
  return "Import interrupted";
}
