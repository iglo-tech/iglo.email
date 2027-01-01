import type { Evidence } from "@/inbox/evidence";
import type { StoredFile } from "@/inbox/files";
import type { InboxStore } from "@/inbox/store";
import type { Folder, Address } from "@/inbox/types";
import { MAX_RAW } from "@/inbox/mime";
import type { ChildCommand } from "@/inbox/child";
import { parseImportedMessage, parseIncoming, parseInChild } from "@/inbox/parser";
import { hasReceipt, replayReceipt, saveReports } from "@/deliverability/reports";
import { evaluateFilter, filterRules, judgedMessage, verdictSpam } from "@/inbox/filter";
import type { FilterDecision, FilterMode, FilterRule, VolumeMeter } from "@/inbox/filter";
import type { FilterBrand } from "@/inbox/brands";
import { recordVolume, volumeCounts } from "@/inbox/volume";

export interface Verdicts {
  spam?: string;
  virus?: string;
  spf?: string;
  dkim?: string;
  dmarc?: string;
  policy?: string;
}
export interface DeliveryMeta {
  mailbox: string;
  sourceDigest?: string;
  evidence?: Evidence;
  swept?: boolean;
  repair?: string;
  beforeCommit?: () => void;
  beforeReplay?: (message: string) => void;
  deliveredTo?: string;
  verdicts?: Verdicts;
  imported?: boolean;
  folder?: Folder;
  read?: boolean;
  starred?: boolean;
  direction?: "outbound" | "inbound";
  receivedAt?: Date;
  /** The antispam engine's decision for this delivery, judged in `createDelivery` (#401). */
  filter?: FilterDecision;
  /** Runs in the transaction that stores a new copy, never for a duplicate. */
  stored?: () => void;
  /**
   * A sender rule matched this copy as mute (#402, decided in intake): delivery files it in archive
   * with no push, ahead of a spam verdict or an enforced filter action — except a virus FAIL, which
   * still files spam with downloads refused.
   */
  muted?: boolean;
}
/** Delivery's own switches into the filter engine: its rules and where their modes are read from. */
export interface FilterSource {
  readonly rules?: ReadonlyArray<FilterRule>;
  readonly modes?: () => Readonly<Record<string, FilterMode>>;
  /** The brands the impersonation rule watches (#406), read at delivery time like the modes. */
  readonly brands?: () => ReadonlyArray<FilterBrand> | undefined;
  /**
   * The volume rules' 24-hour limits (#412), read at delivery time like the modes. Absent, no
   * copy is counted and neither volume rule fires; production wiring always supplies them.
   */
  readonly volume?: () => { readonly address: number; readonly domain: number };
  /** Told when a rule throws. Its message is judged by the other rules and delivered. */
  readonly attention?: (message: string) => void;
}
export interface Delivery {
  message: string;
  thread: string;
  duplicate: boolean;
  push: { from: Address; subject: string; snippet: string } | null;
}
export function spam(v: Verdicts) {
  return verdictSpam(v);
}
export class ParserSlot {
  private busy = false;
  private readonly live: Array<() => void> = [];
  private readonly imports: Array<() => void> = [];

  async run<T>(imported: boolean, work: () => Promise<T>) {
    if (this.busy) {
      const queue = imported ? this.imports : this.live;
      const waiting = Promise.withResolvers<void>();
      queue.push(waiting.resolve);
      await waiting.promise;
    }
    this.busy = true;
    try {
      return await work();
    } finally {
      const next = this.live.shift() ?? this.imports.shift();
      if (next) {
        next();
      } else {
        this.busy = false;
      }
    }
  }
}

export function createDelivery(
  store: InboxStore,
  command?: ChildCommand,
  slot = new ParserSlot(),
  filter?: FilterSource,
) {
  const deliver = async (raw: Uint8Array | Blob, meta: DeliveryMeta): Promise<Delivery> => {
    store.checkActive();
    if ("arrayBuffer" in raw && raw.size > MAX_RAW) {
      throw new RangeError("Message too large");
    }
    const bytes = "arrayBuffer" in raw ? new Uint8Array(await raw.arrayBuffer()) : raw;
    store.checkActive();
    if (bytes.length > MAX_RAW) {
      throw new RangeError("Message too large");
    }
    const digest = (!meta.evidence && meta.sourceDigest) || Bun.SHA256.hash(bytes, "hex");
    if (
      meta.evidence &&
      ((meta.sourceDigest && digest !== meta.sourceDigest) ||
        (meta.evidence.digest !== null && meta.evidence.digest !== digest) ||
        (meta.swept && meta.evidence.state === "complete"))
    ) {
      throw new Error("Unverified inbox source");
    }
    const hash = "sha256:" + digest;
    const replay = !meta.repair && store.duplicate(meta, hash);
    if (replay) {
      return replay;
    }
    const incoming = meta.sourceDigest && !meta.imported && !meta.repair && !command;
    if (incoming && hasReceipt(store.db, digest)) {
      replayReceipt(store.db, digest, meta.evidence, meta.beforeCommit);
      return { message: "dmarc:" + digest, thread: "", duplicate: true, push: null };
    }
    const mail = incoming
      ? await parseIncoming(bytes, store.clock)
      : !command && meta.imported && meta.direction !== "outbound" && meta.deliveredTo === undefined
        ? await parseImportedMessage(bytes, store.clock)
        : await parseInChild(bytes, store.clock, command);
    store.checkActive();
    if (incoming && mail.dmarc) {
      const saved = saveReports(
        store.db,
        digest,
        mail.dmarc,
        (meta.receivedAt ?? store.clock.now()).toISOString(),
        meta.evidence,
        meta.beforeCommit,
      );
      return { message: "dmarc:" + digest, thread: "", duplicate: !saved, push: null };
    }
    // The antispam engine runs on live inbound mail only: imports and repairs keep the folder they
    // were given, and a message that failed to parse has too little to judge (#401). A copy is on
    // the live path when intake supplied its SES verdicts; imports carry none and are never judged
    // here. The tier (#400) and the references lookup are read per mailbox for this copy (#408).
    if (!meta.imported && !meta.repair && meta.direction !== "outbound" && !mail.failed) {
      const verdicts = meta.verdicts ?? {};
      const senderTier = store.senderTier(meta.mailbox, mail.from.address);
      const replyInThread = store.replyInThread(meta.mailbox, [mail.inReplyTo, ...mail.references]);
      const at = store.clock.now().toISOString();
      const modes = filter?.modes?.() ?? {};
      // The volume counts (#412, this message included) and the spam-memory lookup (#403) serve only
      // a copy the guards judge. Both are counted in the transaction that stores the copy, so a
      // retried or duplicate delivery spends nothing.
      const judged = judgedMessage({ verdicts, senderTier, replyInThread });
      const limits = judged ? filter?.volume?.() : undefined;
      const counted = {
        address: !!limits && modes["volume-address"] !== "off" && limits.address > 0,
        domain: !!limits && modes["volume-domain"] !== "off" && limits.domain > 0,
      };
      const counts = volumeCounts(store.db, meta.mailbox, mail.from.address, at, counted);
      const meter = (kind: "address" | "domain"): VolumeMeter | undefined => {
        const count = counts[kind];
        return limits && count !== undefined ? { count, threshold: limits[kind] } : undefined;
      };
      const spamSample =
        judged && modes["spam-memory"] !== "off"
          ? (store.spamSampleMatch(mail) ?? undefined)
          : undefined;
      const decision = evaluateFilter(
        filter?.rules ?? filterRules,
        () => modes,
        {
          mail,
          verdicts,
          mailbox: meta.mailbox,
          live: meta.verdicts !== undefined,
          senderTier,
          replyInThread,
          brands: filter?.brands?.(),
          volumeAddress: meter("address"),
          volumeDomain: meter("domain"),
          spamSample,
        },
        at,
        filter?.attention,
      );
      meta = {
        ...meta,
        stored: () => {
          if (limits) {
            recordVolume(store.db, meta.mailbox, mail.from.address, at, counted);
          }
          if (spamSample) {
            store.countSpamSample(spamSample.sample.id, at);
          }
        },
      };
      if (decision.hits.length) {
        meta.filter = decision;
      }
    }
    const identity = mail.identity ?? hash;
    const files: Array<StoredFile> = [];
    try {
      files.push(await store.files.put(bytes, true));
      for (const part of mail.attachments) {
        store.checkActive();
        files.push(await store.files.put(part.bytes));
      }
      store.checkActive();
      if (!meta.evidence) {
        meta.beforeCommit?.();
      }
      if (meta.repair) {
        const { delivery, obsolete } = store.repair(
          meta.repair,
          meta,
          mail,
          hash,
          files,
          bytes.length,
        );
        files.length = 0;
        await store.files.discard(obsolete);
        return delivery;
      }
      const result = store.receive(mail, meta, identity, hash, files, bytes.length);
      if (!result.duplicate) {
        files.length = 0;
      }
      return result;
    } finally {
      await store.files.discard(files.map((f) => f.name));
    }
  };
  return async (raw: Uint8Array | Blob, meta: DeliveryMeta) => {
    store.checkActive();
    return slot.run(!!meta.imported, () => deliver(raw, meta));
  };
}
