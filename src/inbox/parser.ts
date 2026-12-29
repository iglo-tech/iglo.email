import { deserialize, serialize } from "bun:jsc";
import type { Clock } from "@/clock";
import { reportsIn } from "@/deliverability/dmarc";
import { childCommand, endWithParent, runChild } from "@/inbox/child";
import type { ChildCommand } from "@/inbox/child";
import { MAX_RAW, parseMime, failedMail } from "@/inbox/mime";
import type { ParsedMail } from "@/inbox/mime";

export const parserArgument = "__inbox-parse";
const MAX_MEMORY_KIB = 512 * 1024;
/** The decoded files of the largest message, and its words in two bytes a character. */
const MAX_OUTPUT = 128 * 1024 * 1024;

export async function runParser() {
  endWithParent();
  const flag = process.argv.at(-1);
  const mail = await parseMime(
    await Bun.stdin.bytes(),
    flag === "--routing" ? "routing" : flag === "--import" ? "import" : "message",
  );
  if (flag === "--incoming") {
    const data = reportsIn(mail);
    if (data) {
      mail.dmarc = data;
    }
  }
  await Bun.write(Bun.stdout, serialize(mail, { binaryType: "nodebuffer" }));
}

if (import.meta.main) {
  await runParser();
}

export async function parseIncoming(raw: Uint8Array, clock: Clock) {
  const mail = await parseInChild(raw, clock, [
    ...childCommand(parserArgument, "parser.ts"),
    "--incoming",
  ]);
  if (mail.failed && !mail.dmarc) {
    const data = reportsIn({ ...mail, attachments: [] });
    if (data) {
      mail.dmarc = data;
    }
  }
  return mail;
}

export function parseRoutingHeaders(headers: Uint8Array, clock: Clock) {
  return parseInChild(headers, clock, [...childCommand(parserArgument, "parser.ts"), "--routing"]);
}

export function parseImportedMessage(raw: Uint8Array, clock: Clock) {
  return parseInChild(raw, clock, [...childCommand(parserArgument, "parser.ts"), "--import"]);
}

function parsed(value: unknown): value is ParsedMail {
  return (
    !!value &&
    typeof value === "object" &&
    "failed" in value &&
    typeof value.failed === "boolean" &&
    "attachments" in value &&
    Array.isArray(value.attachments)
  );
}

export async function parseInChild(
  raw: Uint8Array,
  clock: Clock,
  command: ChildCommand = childCommand(parserArgument, "parser.ts"),
): Promise<ParsedMail> {
  if (raw.length > MAX_RAW) {
    throw new RangeError("Message too large");
  }
  const bytes = await runChild(command, raw, {
    clock,
    deadlineMs: 15_000,
    maxMemoryKiB: MAX_MEMORY_KIB,
    maxOutput: MAX_OUTPUT,
  });
  if (bytes?.length) {
    try {
      const result: unknown = deserialize(bytes);
      if (parsed(result)) {
        return result;
      }
    } catch {
      // Output that is no parsed message counts as a failed parser, so intake does not retry forever.
    }
  }
  return failedMail(raw);
}
