import type { Database } from "bun:sqlite";
import { checkpoints, retryPlan } from "@/inbox/imap-checkpoints";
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
  notice?: string;
  folders: Array<ImportFolder>;
  skipped_folders: Array<string>;
  skipped: number;
  imported: number;
  duplicates: number;
  failed: number;
  failures: Array<{ folder: string; uid: number; reason: string }>;
}

const rank = (folder: SourceFolder) =>
  folder.skip ? 4 : folder.all ? 3 : folder.inbox ? 0 : folder.sent ? 1 : 2;
const names = Object.entries({
  sent: /^(sent( items| messages| mail)?|wysłane|elementy wysłane|gesendet|gesendete elemente|envoyés|messages envoyés|enviados|elementos enviados|posta inviata)$/,
  drafts: /^(drafts|robocze|wersje robocze|szkice|entwürfe|brouillons|borradores|bozze)$/,
  junk: /^(junk( e-?mail)?|spam|wiadomości-śmieci|correo no deseado|courrier indésirable|posta indesiderata)$/,
  trash:
    /^(trash|bin|deleted (items|messages)|kosz|elementy usunięte|papierkorb|gelöschte elemente|corbeille|papelera|cestino)$/,
  all: /^(all mail|wszystkie|alle nachrichten|tous les messages|todos|tutti i messaggi)$/,
});
async function folders(client: ImapFlow, input: ImapImportInput) {
  const gmail = client.capabilities.has("X-GM-EXT-1");
  const explicit = new Set<string>();
  const listed = (await client.list()).map((item) => {
    const flags = Array.from(item.flags, (f) => f.toLowerCase());
    const roles = new Set(
      flags
        .filter((f) =>
          /^\\(sent|junk|drafts|trash|archive|all|allmail|spam|inbox|flagged|important)$/.test(f),
        )
        .map((f) =>
          f === String.raw`\spam` ? "junk" : f === String.raw`\allmail` ? "all" : f.slice(1),
        ),
    );
    for (const role of roles) {
      explicit.add(role);
    }
    return { item, flags, roles };
  });
  const result = [];
  for (const { item, flags, roles } of listed) {
    if (flags.includes(String.raw`\noselect`) || flags.includes(String.raw`\nonexistent`)) {
      continue;
    }
    const parent = item.path.slice(0, item.path.length - item.name.length);
    const root =
      !parent ||
      parent === client.namespace?.prefix ||
      parent.toLowerCase() === "inbox" + item.delimiter;
    if (root && !roles.size) {
      const name = item.name.toLowerCase();
      for (const [role, pattern] of names) {
        if (!explicit.has(role) && !(gmail && role === "sent") && pattern.test(name)) {
          roles.add(role);
        }
      }
    }
    if (item.path.toLowerCase() === "inbox") {
      roles.add("inbox");
    }
    const skip =
      roles.has("junk") || roles.has("trash")
        ? "Move messages you want to keep to another folder and run the import again."
        : roles.has("drafts") && !input.include?.includes("drafts")
          ? "Include drafts to import this folder as received mail in archive."
          : "";
    result.push({
      name: item.path,
      skip,
      gmail,
      all: roles.has("all"),
      inbox: roles.has("inbox"),
      sent: roles.has("sent"),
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
  gmail: boolean;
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
    folder.all &&
    (markers.has(String.raw`\trash`) ||
      markers.has(String.raw`\spam`) ||
      markers.has(String.raw`\junk`))
  ) {
    return;
  }
  if (markers.has(String.raw`\draft`)) {
    return input.include?.includes("drafts") ? { sent: false, inbox: false } : undefined;
  }
  return {
    sent:
      folder.sent ||
      ((folder.gmail || folder.all) &&
        rows.some((r) =>
          Array.from(r.labels ?? []).some((l) => l.toLowerCase() === String.raw`\sent`),
        )),
    inbox: folder.inbox || (folder.all && markers.has(String.raw`\inbox`)),
  };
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
  if (login && /too many failed attempts/i.test(details)) {
    return false;
  }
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

const fields = { uid: true, size: true, flags: true, labels: true };
async function metadata(client: ImapFlow, start: number, end: number, singles: boolean) {
  const range = start + ":" + end;
  const uids = singles
    ? await client.search({ seq: range }, { uid: true }).catch((error: unknown) => {
        if (!client.usable) {
          throw error;
        }
        return false as const;
      })
    : false;
  const rows = uids ? [] : await client.fetchAll(range, fields);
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
  if (uids) {
    uids.sort((a, b) => a - b);
  }
  let previous = 0;
  for (let seq = start; seq <= end; seq++) {
    const row = bySequence.get(seq);
    // Identify gaps independently so a broken FETCH can be checkpointed by UID.
    let uid = row?.uid ?? (uids && uids.length === end - start + 1 ? uids[seq - start] : undefined);
    if (!uid) {
      const ids = await client.search({ seq: String(seq) }, { uid: true });
      if (ids && ids.length === 1) {
        uid = ids[0];
      }
    }
    if (!uid || uid <= previous || !client.usable) {
      throw new Error("Invalid UID list");
    }
    previous = uid;
    result.push({ uid, row, seq });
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

const metadataFailure = new Error("Metadata unavailable");
async function processMessage(
  client: ImapFlow,
  folder: SourceFolder,
  input: ImapImportInput,
  item: Awaited<ReturnType<typeof metadata>>[number],
  seen: GmailIds,
  options: Options,
) {
  const { uid, seq } = item;
  const row =
    item.row ??
    (await timed(client, options.clock, () => client.fetchOne(String(seq), fields)).catch(() => {
      throw metadataFailure;
    }));
  if (!row || row.uid !== uid || row.seq !== seq) {
    throw metadataFailure;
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
  let consecutive = 0,
    singleThrough = 0;
  let retryUid = 0;
  const deferred = new Map<number, bigint>();
  const queue = retryPlan(options.db, input);
  const unreadable = new Set<number>();
  let prior = queue.first();
  let retrying = false;
  const throttle = "IMAP login temporarily unavailable. Try again later.";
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
  const bounds = new Map<number, number>();
  function arrivals() {
    state.notice =
      "Mail arriving after a folder opens is left for normal delivery or the next import.";
  }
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
      retries = 0;
      if (settled && !known) {
        consecutive = 0;
      }
    } else {
      state.failed++;
      if (state.failures.length < 100) {
        state.failures.push({ folder: progress.name, uid, reason: outcome });
      }
    }
    const processed = progress.processed + 1;
    const updated = {
      ...progress,
      processed,
      total: Math.max(progress.total ?? 0, processed),
    };
    state.folders[index] =
      outcome === "skipped" ? { ...updated, skipped: (progress.skipped ?? 0) + 1 } : updated;
    if (prior?.uid) {
      queue.done();
      prior = queue.first();
    }
    outstanding.delete(uid);
    lastUid = uid;
    retryUid = 0;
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
      queue.failed(index, must(plan?.[index], "folder").name);
      state.folders[index] = { ...must(state.folders[index], "folder"), error };
    }
    persist();
    cursor = undefined;
    validity = undefined;
    lastUid = 0;
    retryUid = singleThrough = 0;
    selectFolder(index + 1);
  }
  function selectFolder(start: number) {
    index = start;
    while (!retrying && unreadable.has(index)) {
      index++;
    }
    if (plan && (retrying || index === plan.length)) {
      retrying = true;
      prior = queue.first();
      index = prior?.index ?? plan.length;
    }
  }
  while (!signal.aborted) {
    let active = 0,
      listingEnd = 0,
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
      client.on("exists", ({ count, prevCount }) => {
        if (count > prevCount) {
          arrivals();
        }
      });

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
        for (const [i, folder] of plan.entries()) {
          if (!folder.skip && queue.deferFolder(i, folder.name)) {
            unreadable.add(i);
          }
        }
        selectFolder(0);
        persist();
      }
      readingFolder = true;
      while (index < plan.length) {
        const folder = must(plan[index], "folder");
        const progress = must(state.folders[index], "progress");
        const box = await timed(connection, clock, () =>
          connection.mailboxOpen(folder.name, { readOnly: true }),
        ).catch((error: unknown) => {
          if (folder.skip) {
            return null;
          }
          throw error;
        });
        if (box) {
          retries = 0;
        }
        if (!box || folder.skip) {
          state.folders[index] = { ...progress, total: box?.exists ?? null };
          nextFolder(folder.skip ? undefined : "Unable to read folder");
          continue;
        }
        validity ??= deferred.get(index);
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
        if (prior?.uid === 0) {
          queue.opened(cursor.id);
          queue.done();
          prior = null;
        }
        const total = progress.total ?? box.exists;
        const count = Math.min(total, box.exists);
        let upper = bounds.get(index);
        if (upper === undefined) {
          upper = box.uidNext > count ? box.uidNext - 1 : 0;
          if (!upper && count) {
            const last = await timed(connection, clock, () =>
              metadata(connection, count, count, true),
            );
            upper = must(last[0], "last UID").uid;
          }
          bounds.set(index, upper);
        }
        if (box.exists > total || box.uidNext > upper + 1) {
          arrivals();
        }
        state.folders[index] = { ...progress, total };
        persist();
        if (prior) {
          while (prior?.index === index && prior.uid) {
            active = prior.uid;
            const outcome = await processMessage(connection, folder, input, prior, seen, options);
            finishUid(active, outcome);
            active = 0;
          }
          nextFolder();
          continue;
        }
        for (let seq = 1; seq <= count; seq += 256) {
          listingEnd = Math.min(count, seq + 255);
          const singles = seq <= singleThrough || (cursor.hasRetries && seq <= cursor.initialHigh);
          const batch = await timed(connection, clock, () =>
            metadata(connection, seq, listingEnd, singles),
          );
          retries = 0;
          listingEnd = 0;
          const ready = [];
          try {
            for (const item of batch) {
              const { uid } = item;
              if (uid > upper) {
                arrivals();
                break;
              }
              if (uid <= lastUid) {
                continue;
              }
              const known = cursor.known(uid);
              if (!known && uid <= cursor.initialHigh) {
                deferred.set(index, validity);
                queue.defer(index, cursor.id, uid, item.seq);
                continue;
              }
              outstanding.add(uid);
              ready.push({ item, known });
            }
          } catch {
            throw localFailure;
          }
          for (const { item, known } of ready) {
            const { uid } = item;
            signal.throwIfAborted();
            for (const known of outstanding) {
              if (known >= uid) {
                break;
              }
              finishUid(known, "Gone at source");
            }
            active = uid;
            const outcome = known
              ? "duplicates"
              : await processMessage(connection, folder, input, item, seen, options);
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
          deferred.has(index) || final.processed === final.total
            ? undefined
            : "Mailbox changed. Run the import again.",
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
      const limit = limited(error, !readingFolder);
      if (
        !limit &&
        error instanceof Error &&
        "authenticationFailed" in error &&
        error.authenticationFailed
      ) {
        return "IMAP authentication failed";
      }
      if (active) {
        if (retryUid === active || consecutive) {
          const wasRetry = !!prior;
          finishUid(
            active,
            error === metadataFailure ? "Metadata unavailable" : "Source download failed",
          );
          if (wasRetry && prior?.index !== index) {
            nextFolder();
          }
          if (++consecutive >= 2) {
            return "IMAP stopped after consecutive read failures.";
          }
        } else {
          retryUid = active;
        }
      } else if (listingEnd > singleThrough) {
        singleThrough = listingEnd;
      } else if (readingFolder) {
        nextFolder("Unable to read folder");
        if (++consecutive >= 2 || index === plan?.length) {
          return "Some folders could not be imported";
        }
      }
      if (retries >= (plan ? 4 : 3)) {
        if (plan && index < plan.length) {
          nextFolder("Unable to reconnect to read folder");
        }
        return limit && !readingFolder ? throttle : "IMAP connection failed";
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
      cursor?.flush();
    }
    await clock.sleep(1000 * 2 ** Math.min(retries++, 2), signal);
  }
  return "Import interrupted";
}
