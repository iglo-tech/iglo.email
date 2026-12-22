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
  failures: Array<{ folder: string; uid: number }>;
}

async function folders(client: ImapFlow, input: ImapImportInput, skipped: Array<string>) {
  const result = [];
  for (const item of await client.list()) {
    const flags = Array.from(item.flags, (f) => f.toLowerCase());
    if (flags.includes(String.raw`\noselect`) || flags.includes(String.raw`\nonexistent`)) {
      continue;
    }
    const use =
      flags.find((f) => /^\\(sent|junk|drafts|trash|archive|all|allmail|spam|inbox)$/.test(f)) ??
      item.specialUse?.toLowerCase();
    const all =
      use === String.raw`\all` ||
      use === String.raw`\allmail` ||
      (!use && item.name.toLowerCase() === "all mail");
    const junk = use === String.raw`\junk` || use === String.raw`\spam`;
    const optional = junk ? "junk" : use === String.raw`\drafts` ? "drafts" : null;
    if (optional && !input.include?.includes(optional)) {
      skipped.push(item.path.replaceAll(input.password, "[hidden]"));
      continue;
    }
    const inbox = use === String.raw`\inbox` || item.path.toLowerCase() === "inbox";
    result.push({
      name: item.path,
      all,
      sent: use === String.raw`\sent`,
      inbox,
      junk,
      trash: use === String.raw`\trash`,
    });
  }
  return result.sort(
    (a, b) =>
      Number(a.all) - Number(b.all) ||
      Number(b.inbox) - Number(a.inbox) ||
      Number(b.sent) - Number(a.sent),
  );
}

// Keep at most one downloaded source, including while live mail has the parser.
export class ImportDownloads {
  private busy = false;
  private readonly queue = new Set<() => void>();
  async run<T>(signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted();
    if (this.busy) {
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
    this.busy = true;
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const next = this.queue.values().next();
      if (next.done) {
        this.busy = false;
      } else {
        this.queue.delete(next.value);
        next.value();
      }
    }
  }
}

interface Options {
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

type SourceFolder = Awaited<ReturnType<typeof folders>>[number];

function allMailFolder(
  input: ImapImportInput,
  msg: { flags?: Set<string> | undefined; labels?: Set<string> | undefined },
) {
  const markers = new Set(
    [...(msg.flags ?? []), ...(msg.labels ?? [])].map((v) => v.toLowerCase()),
  );
  if (
    markers.has(String.raw`\trash`) ||
    markers.has(String.raw`\deleted`) ||
    (!input.include?.includes("drafts") && markers.has(String.raw`\draft`))
  ) {
    return "skipped";
  }
  if ([String.raw`\spam`, String.raw`\junk`, "$junk"].some((v) => markers.has(v))) {
    return input.include?.includes("junk") ? "spam" : "skipped";
  }
  return "archive";
}

async function copy(
  client: ImapFlow,
  folder: SourceFolder,
  input: ImapImportInput,
  uid: number,
  size: number | undefined,
  spam: boolean,
  options: Options,
) {
  if (size !== undefined && size > MAX_RAW) {
    return "failed";
  }
  const deadline = new AbortController();
  void options.clock.sleep(30_000, deadline.signal).then(
    () => client.close(),
    () => {},
  );
  const msg = await client
    .fetchOne(
      String(uid),
      {
        source: { maxLength: MAX_RAW + 1 },
        flags: true,
        labels: folder.all,
        internalDate: true,
        uid: true,
      },
      { uid: true },
    )
    .finally(() => deadline.abort());
  if (
    !msg ||
    msg.uid !== uid ||
    !msg.source?.length ||
    msg.source.length > MAX_RAW ||
    (size !== undefined && msg.source.length !== size)
  ) {
    if (!client.usable) {
      throw new Error("Disconnected");
    }
    return "failed";
  }
  options.signal.throwIfAborted();
  const destination = folder.all ? allMailFolder(input, msg) : undefined;
  if (destination === "skipped") {
    return "skipped";
  }
  const result = await options.deliver(msg.source, {
    mailbox: input.mailbox,
    imported: true,
    direction: folder.sent ? "outbound" : "inbound",
    folder: folder.inbox
      ? "inbox"
      : folder.junk || spam || destination === "spam"
        ? "spam"
        : folder.trash
          ? "trash"
          : "archive",
    read: msg.flags?.has(String.raw`\Seen`) ?? false,
    starred: msg.flags?.has(String.raw`\Flagged`) ?? false,
    receivedAt:
      msg.internalDate && typeof msg.internalDate !== "string"
        ? msg.internalDate
        : options.clock.now(),
  });
  return result.duplicate ? "duplicates" : "imported";
}

async function metadata(client: ImapFlow, start: number, end: number, all: boolean) {
  const fields = { uid: true, size: true, flags: all, labels: all };
  const rows = await client.fetchAll(start + ":" + end, fields);
  const bySequence = new Map(rows.map((row) => [row.seq, row]));
  const result = [];
  let previous = 0;
  for (let seq = start; seq <= end; seq++) {
    const row = bySequence.get(seq) ?? (await client.fetchOne(String(seq), fields));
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
    return "failed";
  }
  const destination = folder.all ? allMailFolder(input, row) : undefined;
  if (destination === "skipped") {
    return "skipped";
  }
  const entry = client.capabilities.has("X-GM-EXT-1") ? seen.lookup(row.emailId) : undefined;
  if (entry?.known) {
    return "duplicates";
  }
  const outcome = await options.downloads
    .run(options.signal, () =>
      copy(client, folder, input, uid, row.size, destination === "spam", options),
    )
    .catch((error: unknown) => {
      if (!client.usable || options.signal.aborted) {
        throw error;
      }
      return "failed" as const;
    });
  if (!folder.all && (outcome === "imported" || outcome === "duplicates")) {
    entry?.remember();
  }
  return outcome;
}

export async function importImap(input: ImapImportInput, options: Options) {
  const { signal, clock, save } = options;
  let checkpoint = 0;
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
  let plan: Awaited<ReturnType<typeof folders>> | undefined;
  let index = 0,
    lastUid = 0,
    retries = 0,
    validity: bigint | undefined;
  while (!signal.aborted) {
    let client: ImapFlow | undefined;
    const close = () => client?.close();
    try {
      const addresses = await resolve(input.host, signal);
      signal.throwIfAborted();
      if (
        !addresses.length ||
        (options.blockPrivate() && addresses.some((a) => blockedAddress(a.address)))
      ) {
        return "IMAP address refused";
      }
      const address = must(addresses[retries % addresses.length], "IMAP address");
      const { ImapFlow } = await import("imapflow");
      signal.throwIfAborted();
      client = new ImapFlow({
        host: address.address,
        servername: isIP(input.host) ? undefined : input.host,
        port: input.port ?? 993,
        secure: true,
        tls: { rejectUnauthorized: true },
        auth: { user: input.username, pass: input.password },
        logger: false,
        disableAutoIdle: true,
        disableCompression: true,
        maxLiteralSize: MAX_RAW + 1,
        maxResponseSize: MAX_RAW + 1024 * 1024,
        socketTimeout: 30_000,
      });
      client.on("error", close);
      signal.addEventListener("abort", close, { once: true });
      // Sequence numbers shift after EXPUNGE. Reopen and resume by UID instead of skipping a row.
      client.on("expunge", close);
      await client.connect();
      if (!plan) {
        plan = await folders(client, input, state.skipped_folders);
        state.folders = plan.map(({ name }) => ({
          name: name.replaceAll(input.password, "[hidden]"),
          total: null,
          processed: 0,
        }));
        save(state);
      }
      for (; index < plan.length; index++) {
        const folder = must(plan[index], "folder");
        const progress = { ...must(state.folders[index], "progress") };
        const box = await client.mailboxOpen(folder.name, { readOnly: true });
        if (validity !== undefined && box.uidValidity !== validity) {
          return "Mailbox changed; run it again";
        }
        validity = box.uidValidity;
        progress.total = box.exists;
        state.folders[index] = progress;
        save(state);
        const count = box.exists;
        for (let seq = 1; seq <= count; seq += 256) {
          const batch = await metadata(client, seq, Math.min(count, seq + 255), folder.all);
          for (const item of batch) {
            const { uid } = item;
            if (uid <= lastUid) {
              continue;
            }
            signal.throwIfAborted();
            const outcome = await processMessage(client, folder, input, item, seen, options);
            state[outcome]++;
            if (outcome === "failed" && state.failures.length < 100) {
              state.failures.push({ folder: progress.name, uid });
            }
            progress.processed++;
            lastUid = uid;
            retries = 0;
            const time = clock.now().getTime();
            if (time >= checkpoint || progress.processed === progress.total) {
              save(state);
              checkpoint = time + 1000;
            }
          }
        }
        if (progress.processed !== progress.total) {
          return "Mailbox changed; run it again";
        }
        lastUid = 0;
        validity = undefined;
      }
      return "";
    } catch (error) {
      if (signal.aborted) {
        break;
      }
      if (error instanceof Error && "authenticationFailed" in error && error.authenticationFailed) {
        return "IMAP authentication failed";
      }
      if (retries >= 3) {
        return "IMAP connection or mailbox failed";
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
    await clock.sleep(1000 * 2 ** retries++, signal);
  }
  return "Import interrupted";
}
