import type { Database } from "bun:sqlite";
import { checkpoints, retryPlan } from "@/inbox/imap-checkpoints";
import { must } from "@/invariant";
import { isMap } from "node:util/types";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import type { ImapFlow } from "imapflow";
import type { Clock } from "@/clock";
import { deletedImport } from "@/inbox/store";
import type { createDelivery, Delivery, DeliveryMeta } from "@/inbox/deliver";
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
  private readonly release = () => {
    const next = this.queue.values().next();
    if (next.done) {
      this.active--;
    } else {
      this.queue.delete(next.value);
      next.value();
    }
  };
  /** HTTP uploads must not queue with request bodies waiting to be read. */
  tryAcquire() {
    if (this.active >= 2) {
      return null;
    }
    this.active++;
    return this.release;
  }
  async run<T>(signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted();
    if (!this.tryAcquire()) {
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
    }
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      this.release();
    }
  }
}

export interface ImapSource {
  folder: string;
  uidValidity: string;
  uid: number;
}
export interface ImportPolicy {
  audience: string;
  check(): void;
  copy(raw: Uint8Array, meta: DeliveryMeta, source: ImapSource): Promise<Delivery>;
}
interface Options {
  policy?: ImportPolicy | undefined;
  db: Database;
  ca?: Buffer | undefined;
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
  row: Markers & { seq: number },
  options: Options,
  validity: bigint,
  shifted: () => void,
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
    return !msg && (await gone(client, options.clock, uid))
      ? "Gone at source"
      : "Source unavailable";
  }
  if (msg.seq < row.seq) {
    shifted();
  }
  if (msg.source.length > MAX_RAW) {
    return "Message exceeds 40 MiB";
  }
  options.signal.throwIfAborted();
  const target = destination(input, folder, row, msg);
  if (!target) {
    return "skipped";
  }
  const meta: DeliveryMeta = {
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
  };
  const result = await (
    options.policy
      ? options.policy.copy(msg.source, meta, {
          folder: folder.name,
          uidValidity: String(validity),
          uid,
        })
      : options.deliver(msg.source, meta)
  ).catch((error: unknown) => {
    if (error === deletedImport) {
      return null;
    }
    throw localFailure;
  });
  if (!result) {
    return "deleted";
  }
  return result.duplicate ? "duplicates" : "imported";
}

const fields = { uid: true, size: true, flags: true, labels: true };
type Item = { uid: number; row: Awaited<ReturnType<ImapFlow["fetchAll"]>>[number] | undefined };
async function sequenceUid(client: ImapFlow, seq: number) {
  const ids = await client.search({ seq: String(seq) }, { uid: true }).catch((error: unknown) => {
    if (!client.usable) {
      throw error;
    }
    return false as const;
  });
  if (ids && ids.length === 1 && ids[0]) {
    return ids[0];
  }
  const last = await client.fetchOne(String(seq), fields);
  if (!last || !last.uid || last.seq !== seq) {
    throw metadataFailure;
  }
  return last.uid;
}

async function listUids(
  client: ImapFlow,
  start: number,
  upper: number,
  count: number,
  full: boolean,
) {
  const found = full
    ? false
    : await client.search({ uid: start + ":" + upper }, { uid: true }).catch((error: unknown) => {
        if (!client.usable) {
          throw error;
        }
        return false as const;
      });
  const ids = found || [];
  if (!found) {
    for (let seq = 1; seq <= count; seq += 256) {
      const end = Math.min(count, seq + 255);
      const rows = await client.fetchAll(seq + ":" + end, fields);
      for (const row of rows) {
        if (row.seq >= seq && row.seq <= end && row.uid >= start && row.uid <= upper) {
          ids.push(row.uid);
        }
      }
    }
  }
  ids.sort((a, b) => a - b);
  let length = 0;
  for (const uid of ids) {
    if (!Number.isInteger(uid) || uid < start || uid > upper) {
      throw metadataFailure;
    }
    if (uid !== ids[length - 1]) {
      ids[length++] = uid;
    }
  }
  ids.length = length;
  return Uint32Array.from(ids);
}

async function gone(client: ImapFlow, clock: Clock, uid: number) {
  const box = client.mailbox;
  if (!box || !client.usable) {
    throw metadataFailure;
  }
  if (box.exists === 0) {
    return true;
  }
  const ids = await timed(client, clock, () =>
    client.search({ uid: String(uid) }, { uid: true, strict: true }),
  );
  if (ids) {
    return ids.length === 0;
  }
  // SEARCH refused. UIDs increase with sequence number, so probe only the possible interval.
  let low = 1,
    high = Math.min(uid, box.exists);
  while (low <= high) {
    const seq = Math.floor((low + high) / 2);
    const row = await timed(client, clock, () => client.fetchOne(String(seq), fields));
    if (!row || row.seq !== seq || !row.uid || !client.usable) {
      throw metadataFailure;
    }
    if (row.uid === uid) {
      return false;
    }
    if (row.uid < uid) {
      low = seq + 1;
    } else {
      high = seq - 1;
    }
  }
  return true;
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
  item: Item,
  seen: GmailIds,
  options: Options,
  validity: bigint,
  shifted: () => void,
) {
  const { uid } = item;
  const row =
    item.row ??
    (await timed(client, options.clock, () =>
      client.fetchOne(String(uid), fields, { uid: true }),
    ).catch(() => {
      throw metadataFailure;
    }));
  if (!row && client.usable && (await gone(client, options.clock, uid))) {
    return "Gone at source";
  }
  if (!row || row.uid !== uid) {
    throw metadataFailure;
  }
  item.row = row;
  if (!destination(input, folder, row)) {
    return "skipped";
  }
  const entry =
    !options.policy && client.capabilities.has("X-GM-EXT-1") ? seen.lookup(row.emailId) : undefined;
  if (entry?.known) {
    return "duplicates";
  }
  const outcome = await options.downloads.run(options.signal, () =>
    copy(client, folder, input, uid, row.size, row, options, validity, shifted),
  );
  if (
    !folder.all &&
    (outcome === "imported" || outcome === "duplicates" || outcome === "deleted")
  ) {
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
  let batch: Array<Item> = [];
  let listingUids: Uint32Array | undefined;
  let verified = false,
    offset = 0,
    full = false;
  let skippedPhase = false,
    across = false;
  const excessRetries = new Map<number, number>();
  let consecutive = 0,
    width = 256,
    pending = 0;
  let postponed = false;
  let previousFailure = -1;
  let failureFolder = -1;
  let retryUid = 0;
  let retryMetadata = false;
  let checkedTail = false;
  let openingRetry = false;
  const deferred = new Map<number, bigint>();
  function check() {
    try {
      options.policy?.check();
    } catch {
      throw localFailure;
    }
  }
  const queue = retryPlan(options.db, input, check);
  const unreadable = new Set<number>();
  let prior = queue.first();
  let retrying = false;
  const throttle = "IMAP login temporarily unavailable. Try again later.";
  let deleted = 0;
  function persist() {
    try {
      if (!cursor?.flush()) {
        save(state);
      }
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
  let arrivalNotice = "";
  function updateNotice() {
    const detail =
      deleted === 1
        ? "1 duplicate was left out because you deleted it here for good."
        : deleted
          ? `${deleted} of the duplicates were left out because you deleted them here for good.`
          : "";
    state.notice = [arrivalNotice, detail].filter(Boolean).join(" ");
  }
  function arrivals() {
    arrivalNotice =
      "Mail arriving after a folder opens is left for normal delivery or the next import.";
    updateNotice();
  }
  const listed = new Map<unknown, unknown>();
  let plan: Array<SourceFolder> | undefined;
  let index = 0,
    lastUid = 0,
    retries = 0,
    validity: bigint | undefined;
  function finishUid(uid: number, result: string, absentAtOpen = false) {
    const progress = must(state.folders[index], "progress");
    const outcome = result === "deleted" ? "duplicates" : result;
    if (result === "deleted") {
      deleted++;
      updateNotice();
    }
    const vanished = outcome === "Gone at source";
    const settled = outcome === "imported" || outcome === "duplicates";
    if (settled || outcome === "skipped") {
      state[outcome]++;
      retries = 0;
      if (settled) {
        previousFailure = -1;
        consecutive = 0;
      }
    } else if (!vanished) {
      state.failed++;
      if (state.failures.length < 100) {
        state.failures.push({ folder: progress.name, uid, reason: outcome });
      }
    }
    let processed = progress.processed + Number(!vanished);
    if (vanished && absentAtOpen) {
      const excess = excessRetries.get(index) ?? 0;
      if (excess) {
        excessRetries.set(index, excess - 1);
      } else {
        state.duplicates++;
        processed++;
      }
    }
    const updated = {
      ...progress,
      processed,
      total: Math.max((progress.total ?? 0) - Number(vanished && !absentAtOpen), processed),
    };
    state.folders[index] =
      outcome === "skipped" ? { ...updated, skipped: (progress.skipped ?? 0) + 1 } : updated;
    if (prior?.uid) {
      queue.done();
      prior = queue.first();
    } else {
      batch.shift();
      lastUid = uid;
    }
    retryUid = 0;
    const time = clock.now().getTime();
    try {
      cursor?.record(uid, outcome);
      if (result === "deleted" || time >= checkpoint || processed === progress.total) {
        persist();
        checkpoint = time + 1000;
      }
    } catch {
      throw localFailure;
    }
  }
  function countSettled() {
    const final = must(state.folders[index], "folder");
    const remaining = (final.total ?? 0) - final.processed - pending;
    if (remaining < 0) {
      excessRetries.set(index, -remaining);
    }
    const duplicates = Math.max(0, remaining);
    state.duplicates += duplicates;
    state.folders[index] = { ...final, processed: final.processed + duplicates };
  }
  function nextFolder(error?: string) {
    if (error) {
      queue.failed(index, must(plan?.[index], "folder").name);
      state.folders[index] = { ...must(state.folders[index], "folder"), error };
    }
    persist();
    cursor = undefined;
    validity = undefined;
    lastUid = 0;
    retryUid = pending = 0;
    width = 256;
    checkedTail = openingRetry = false;
    batch = [];
    listingUids = undefined;
    verified = full = false;
    offset = 0;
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
  function summary() {
    if (across) {
      return "IMAP stopped after consecutive read failures across folders.";
    }
    if (postponed) {
      return "Remaining messages deferred after consecutive read failures.";
    }
    return state.folders.some((f) => f.error) ? "Some folders could not be imported" : "";
  }
  while (!signal.aborted) {
    let active = 0,
      listing = false,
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
      // ImapFlow otherwise repeats LIST and LSUB before every reconnect's EXAMINE.
      const cache = () =>
        "folders" in connection && isMap(connection.folders) ? connection.folders : undefined;
      if (!plan) {
        plan = await timed(connection, clock, () => folders(connection, input));
        cache()?.forEach((value, key) => listed.set(key, value));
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
      } else {
        const target = cache();
        listed.forEach((value, key) => target?.set(key, value));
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
          cursor ??= checkpoints(
            options.db,
            input,
            folder.name,
            validity,
            box.uidNext,
            () => save(state),
            check,
          );
        } catch {
          throw localFailure;
        }
        if (prior?.uid === 0) {
          queue.opened(cursor.id);
          queue.done();
          prior = null;
        }
        let total = progress.total ?? box.exists;
        const count = Math.min(total, box.exists);
        if (!verified && !prior && count < total) {
          total = count;
          listingUids = undefined;
        }
        let upper = bounds.get(index);
        if (upper === undefined) {
          upper = box.uidNext > count ? box.uidNext - 1 : 0;
          if (!upper && count) {
            upper = await timed(connection, clock, () => sequenceUid(connection, count));
          }
          bounds.set(index, upper);
          deferred.set(index, validity);
          pending = queue.defer(index, cursor.id);
          lastUid = cursor.initialHigh;
        }
        state.folders[index] = { ...progress, total };
        if (box.exists < total && batch.length && !checkedTail) {
          checkedTail = true;
          const tail = count
            ? await timed(connection, clock, () => sequenceUid(connection, count))
            : 0;
          if (tail > upper) {
            arrivals();
          }
          while (batch[0] && batch[0].uid > tail) {
            finishUid(batch[0].uid, "Gone at source");
          }
        }
        if (box.exists > total || box.uidNext > upper + 1) {
          arrivals();
        }
        persist();
        const shifted = () => {
          if (box.exists >= total) {
            arrivals();
          }
        };
        if (prior) {
          while (prior?.index === index && prior.uid) {
            if (prior.skipped && !skippedPhase) {
              skippedPhase = true;
              consecutive = 0;
              previousFailure = -1;
            }
            active = prior.uid;
            const outcome = await processMessage(
              connection,
              folder,
              input,
              prior,
              seen,
              options,
              validity,
              shifted,
            );
            // New arrivals can hide a deletion in EXISTS. Check the last position in our snapshot.
            const size = state.folders[index]?.total ?? 0;
            const absentAtOpen =
              outcome === "Gone at source" &&
              box.exists >= size &&
              (!size ||
                (box.uidNext && box.uidNext <= upper + 1) ||
                (await timed(connection, clock, () => sequenceUid(connection, size))) <= upper);
            finishUid(active, outcome, absentAtOpen);
            active = 0;
          }
          nextFolder();
          continue;
        }
        if (!verified && lastUid < upper && count) {
          listing = true;
          while (!verified) {
            const start = full ? 1 : lastUid + 1;
            const bound = upper;
            listingUids ??= await timed(connection, clock, () =>
              listUids(connection, start, bound, count, full),
            );
            const prefix = total - listingUids.length;
            // Sequence numbers are contiguous even when UIDs have gaps.
            if (
              prefix === 0 ||
              (!full &&
                lastUid > 0 &&
                prefix > 0 &&
                (await timed(connection, clock, () => sequenceUid(connection, prefix))) <= lastUid)
            ) {
              verified = true;
              while (offset < listingUids.length && must(listingUids[offset], "UID") <= lastUid) {
                offset++;
              }
            } else if (!full) {
              full = true;
              listingUids = undefined;
            } else {
              nextFolder(
                "Incomplete listing: " +
                  Math.abs(prefix) +
                  (Math.abs(prefix) === 1 ? " message" : " messages") +
                  " unaccounted for.",
              );
              break;
            }
          }
          listing = false;
          if (!verified) {
            continue;
          }
        }
        while (batch.length || (listingUids && offset < listingUids.length)) {
          if (!batch.length && listingUids) {
            const end = Math.min(offset + width, listingUids.length);
            batch = Array.from(listingUids.subarray(offset, end), (uid) => ({
              uid,
              row: undefined,
            }));
            offset = end;
            if (batch.length > 1) {
              listing = true;
              const range =
                must(batch[0], "first UID").uid + ":" + must(batch.at(-1), "last UID").uid;
              const rows = await timed(connection, clock, () =>
                connection.fetchAll(range, fields, { uid: true }),
              );
              const byUid = new Map(rows.map((row) => [row.uid, row]));
              for (const item of batch) {
                item.row = byUid.get(item.uid);
              }
            }
            listing = false;
          }
          const item = must(batch[0], "UID");
          signal.throwIfAborted();
          active = item.uid;
          const outcome = await processMessage(
            connection,
            folder,
            input,
            item,
            seen,
            options,
            validity,
            shifted,
          );
          finishUid(active, outcome);
          active = 0;
          if (!batch.length) {
            cursor.flush();
          }
        }
        if (count) {
          cursor.advance(upper);
        }
        countSettled();
        nextFolder();
      }
      return summary();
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
        if ((retryUid === active && retryMetadata === (error === metadataFailure)) || consecutive) {
          const wasRetry = !!prior;
          finishUid(
            active,
            error === metadataFailure ? "Metadata unavailable" : "Source download failed",
          );
          const complete = wasRetry
            ? prior?.index !== index || prior.skipped !== skippedPhase
            : !batch.length && offset === listingUids?.length;
          if (!wasRetry && complete) {
            countSettled();
          }
          if (previousFailure >= 0 && previousFailure !== index) {
            across = true;
            if (!skippedPhase && queue.onlySkipped()) {
              retrying = true;
              nextFolder();
              continue;
            }
            return summary();
          }
          if (failureFolder !== index) {
            consecutive = 0;
            failureFolder = index;
          }
          if (++consecutive >= 2) {
            previousFailure = index;
            if (!complete) {
              queue.postpone(index, skippedPhase);
              postponed = true;
            }
            nextFolder();
            if (index === plan?.length) {
              return "IMAP stopped after consecutive read failures.";
            }
          } else if (complete) {
            nextFolder();
          }
        } else {
          retryUid = active;
          retryMetadata = error === metadataFailure;
          width = Math.max(1, Math.floor(width / 2));
        }
      } else if (listing && width > 1) {
        width = Math.floor(width / 2);
      } else if (readingFolder && !openingRetry && !client?.usable && !listing) {
        openingRetry = true;
      } else if (readingFolder) {
        nextFolder("Unable to read folder");
        if (index === plan?.length) {
          return "Some folders could not be imported";
        }
      }
      if (index === plan?.length) {
        return summary();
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
