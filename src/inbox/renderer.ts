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
  textFragment,
} from "@/inbox/render";
import type { DocumentInput } from "@/inbox/render";
import { textOfClean } from "@/inbox/mime";
import { plainText } from "@/messaging/plain";
import { createMessageBudget } from "@/templates/renderer";
import { HttpError } from "@/server/response";
import { createByteGate } from "@/tx/gate";
import type { ByteGate } from "@/tx/gate";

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
const MAX_RSS_KIB = 256 * 1024;
/** 2 MB of markup with every character escaped, and 14 MB of inline images. */
const MAX_OUTPUT = 32 * 1024 * 1024;

type Job =
  | { kind: "document"; input: DocumentInput }
  | { kind: "fragment"; html: string; written: boolean }
  | { kind: "text"; html: string };

function output(job: Job) {
  switch (job.kind) {
    case "document": {
      return documentBody(job.input);
    }
    case "fragment": {
      return sanitizeFragment(job.html, job.written);
    }
    case "text": {
      return plainText(rowsForText(job.html), createMessageBudget());
    }
  }
}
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

const busy = () => new HttpError(429, "Too many messages are being saved or opened. Try again.");

export function createRenderer(options: {
  clock: Clock;
  slots: ByteGate;
  command?: ChildCommand | undefined;
}) {
  const command = options.command ?? childCommand(renderArgument, "renderer.ts");
  /** Null when the child did not finish; "busy" without a place for one in time. */
  async function run(job: Job | (() => Promise<Job>)) {
    const slot = await options.slots.acquire(1);
    if (!slot) {
      return "busy";
    }
    try {
      const ready = typeof job === "function" ? await job() : job;
      return await runChild(command, serialize(ready, { binaryType: "nodebuffer" }), {
        clock: options.clock,
        deadlineMs: RENDER_DEADLINE_MS,
        maxRssKiB: MAX_RSS_KIB,
        maxOutput: MAX_OUTPUT,
      });
    } finally {
      slot.release();
    }
  }
  /** The words of `job`'s result, or why there is none. */
  async function words(job: Exclude<Job, { kind: "document" }>) {
    const result = job.html.trim() ? await run(job) : "";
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
    /** A message to quote in an answer, by the same rule. */
    async quote(html: string, text: string) {
      const clean = await words({ kind: "fragment", html, written: false });
      return clean === "busy" ? textFragment(text) : clean || textFragment(text);
    },
    /** Markup written here, which is refused rather than kept uncleaned. */
    async written(html: string) {
      const clean = await words({ kind: "fragment", html, written: true });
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
    /** The plain-text part of a cleaned draft. */
    async plain(html: string) {
      const text = await words({ kind: "text", html });
      if (text === "busy") {
        throw busy();
      }
      return text || textOfClean(html);
    },
  };
}
export type Renderer = ReturnType<typeof createRenderer>;
