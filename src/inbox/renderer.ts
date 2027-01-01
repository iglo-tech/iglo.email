// Shows and cleans other people's markup in a child process (docs/design/16-inbox.md, section 9).
import { deserialize, serialize } from "bun:jsc";
import type { Clock } from "@/clock";
import { childCommand, endWithParent, runChild } from "@/inbox/child";
import type { ChildCommand } from "@/inbox/child";
import {
  documentBody,
  documentPage,
  fallbackBody,
  rowsForText,
  sanitizeFragment,
  textDocument,
  textFragment,
} from "@/inbox/render";
import type { DocumentInput } from "@/inbox/render";
import { linksOf } from "@/inbox/sender";
import type { MessageLinks } from "@/inbox/types";
import { textOfClean } from "@/inbox/mime";
import { plainText } from "@/messaging/plain";
import { createMessageBudget } from "@/templates/renderer";
import { HttpError } from "@/server/response";
import { createByteGate } from "@/tx/gate";
import type { ByteGate } from "@/tx/gate";
import type { Room } from "@/inbox/body";

export const renderArgument = "__inbox-render";
/** Several times what the largest ordinary message takes: docs/perf/B192-inbox.md. */
export const RENDER_DEADLINE_MS = 4000;
const RENDER_CHILDREN = 2;
/**
 * No place stays taken past the deadline, so the line always moves. Sixty ordinary messages opened
 * at once are through it long before this, also on a slow host.
 */
export const RENDER_WAIT_MS = 30_000;
const RENDER_WAITERS = 100;
const MAX_MEMORY_KIB = 256 * 1024;
/** 2 MB of markup with every character escaped, and 14 MB of inline images. */
const MAX_OUTPUT = 32 * 1024 * 1024;

type Job =
  | { kind: "links"; html: string; text: string }
  | { kind: "document"; input: DocumentInput }
  | { kind: "fragment"; html: string; written: boolean }
  /** `received`: markup nobody has cleaned yet, as it came in a message. */
  | { kind: "text"; html: string; received: boolean };

function output(job: Job) {
  switch (job.kind) {
    case "document": {
      return documentBody(job.input);
    }
    case "links": {
      return JSON.stringify(
        linksOf(job.html.trim() ? sanitizeFragment(job.html, false) : textDocument(job.text)),
      );
    }
    case "fragment": {
      return sanitizeFragment(job.html, job.written);
    }
    case "text": {
      const html = job.received ? sanitizeFragment(job.html, false) : job.html;
      return plainText(rowsForText(html), createMessageBudget());
    }
  }
}
type Words = Exclude<Job, { kind: "document" }>;
const isJob = (value: unknown): value is Job =>
  !!value && typeof value === "object" && "kind" in value;

export async function runRenderer() {
  endWithParent();
  const job: unknown = deserialize(await Bun.stdin.bytes());
  if (!isJob(job)) {
    throw new Error("Invalid render job");
  }
  await Bun.write(Bun.stdout, await output(job));
}

if (import.meta.main) {
  await runRenderer();
}

/** The process's own few places, apart from the parser's: opening mail never waits for intake. */
export const createRenderSlots = (clock: Clock) =>
  createByteGate({
    clock,
    maxBytes: RENDER_CHILDREN,
    maxHolders: RENDER_CHILDREN,
    waitMs: RENDER_WAIT_MS,
    maxWaiters: RENDER_WAITERS,
  });

/** Up to this many bytes a request holds nothing worth counting, so it never waits for a large one. */
export const SMALL_TEXT = 64 * 1024;
/** What a request that brings markup may send: 4 million characters of it, and the other fields. */
export const MAX_WRITTEN = 16 * 1024 * 1024;
/** The body, its text, the markup in it and the cleaned result. */
const WRITTEN_COPIES = 4;
/** The bodies of all of them together: a body arrives whether or not it is its request's turn. */
const MAX_IN_LINE = 4 * MAX_WRITTEN;
/**
 * What the requests with large markup hold together. One over the limit is refused at once; the
 * others read their body when it is their turn.
 */
export function createTextGate(clock: Clock) {
  const work = createByteGate({
    clock,
    maxBytes: MAX_WRITTEN * WRITTEN_COPIES,
    maxHolders: RENDER_WAITERS,
    waitMs: RENDER_WAIT_MS,
    maxWaiters: RENDER_WAITERS,
  });
  let inLine = 0;
  return {
    /** Room for a body of `bytes`, or of what has arrived of it; null without any. */
    async enter(bytes: number): Promise<Room | null> {
      if (inLine + bytes > MAX_IN_LINE) {
        return null;
      }
      inLine += bytes;
      const room = await work.acquire(bytes * WRITTEN_COPIES);
      if (!room) {
        inLine -= bytes;
        return null;
      }
      let held = bytes;
      return {
        grow(more) {
          if (inLine + more > MAX_IN_LINE || !room.grow(more * WRITTEN_COPIES)) {
            return false;
          }
          inLine += more;
          held += more;
          return true;
        },
        release() {
          inLine -= held;
          held = 0;
          room.release();
        },
      };
    },
  };
}
export type TextGate = ReturnType<typeof createTextGate>;

export const busy = () =>
  new HttpError(429, "Too many messages are being saved or opened. Try again.");

/** The links for an answer, or why there are none. */
export function messageLinks(links: MessageLinks | null): MessageLinks {
  if (!links) {
    throw new HttpError(503, "This message's links could not be checked. Try again.");
  }
  return links;
}

export function createRenderer(options: {
  clock: Clock;
  slots: ByteGate;
  command?: ChildCommand | undefined;
}) {
  const command = options.command ?? childCommand(renderArgument, "renderer.ts");
  /** Null when the child did not finish; "busy" without a place for one in time. */
  async function run(load: () => Promise<Job>) {
    const slot = await options.slots.acquire(1);
    if (!slot) {
      return "busy";
    }
    try {
      return await runChild(command, serialize(await load(), { binaryType: "nodebuffer" }), {
        clock: options.clock,
        deadlineMs: RENDER_DEADLINE_MS,
        maxMemoryKiB: MAX_MEMORY_KIB,
        maxOutput: MAX_OUTPUT,
      });
    } finally {
      slot.release();
    }
  }
  /** The words of a job's result, or why there is none. */
  async function words(load: () => Words) {
    const result = await run(async () => load());
    return result === null || typeof result === "string"
      ? result
      : new TextDecoder().decode(result);
  }
  return {
    /**
     * The message's document; its text alone when that cannot be made in time. `load` runs when it
     * is this message's turn, so those in line hold no pictures in memory.
     */
    async document(load: () => Promise<DocumentInput>, text: () => string, images: boolean) {
      const body = await run(async () => ({ kind: "document", input: await load() }));
      return documentPage(
        body && body !== "busy" && body.length ? body : fallbackBody(text(), body === "busy"),
        images,
      );
    },
    /** A message to quote in an answer, by the same rule. `load` is for its turn too. */
    async quote(load: () => { html: string; text: string }) {
      const clean = await words(() => ({ kind: "fragment", html: load().html, written: false }));
      return clean && clean !== "busy" ? clean : textFragment(load().text);
    },
    /** Where a message's links lead; null when that cannot be told in time. */
    async links(load: () => { html: string; text: string }): Promise<MessageLinks | null> {
      const found = await words(() => ({ kind: "links", ...load() }));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- our own child's answer
      return found && found !== "busy" ? (JSON.parse(found) as MessageLinks) : null;
    },
    /** Markup written here, which is refused rather than kept uncleaned. */
    async written(html: string) {
      if (!html.trim()) {
        return "";
      }
      const clean = await words(() => ({ kind: "fragment", html, written: true }));
      if (clean === "busy") {
        throw busy();
      }
      if (clean === null) {
        throw new HttpError(
          422,
          "This text could not be processed. Remove some of its formatting and try again.",
        );
      }
      return clean;
    },
    /** The plain-text part of a cleaned draft, loaded at its turn. */
    async plain(load: () => string) {
      const text = await words(() => ({ kind: "text", html: load(), received: false }));
      if (text === "busy") {
        throw busy();
      }
      return text || textOfClean(load());
    },
    /** The words of received markup with its lines and links; null when that cannot be made. */
    async readable(load: () => string) {
      const text = await words(() => ({ kind: "text", html: load(), received: true }));
      return text === "busy" ? null : text;
    },
  };
}
export type Renderer = ReturnType<typeof createRenderer>;
