import { deserialize, serialize } from "bun:jsc";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "@/clock";
import { MAX_RAW, parseMime, failedMail } from "@/inbox/mime";
import type { ParsedMail } from "@/inbox/mime";

export const parserArgument = "__inbox-parse";
const MAX_RSS_KIB = 512 * 1024;

export async function runParser() {
  const mail = await parseMime(await Bun.stdin.bytes(), process.argv.at(-1) === "--routing");
  await Bun.write(Bun.stdout, serialize(mail, { binaryType: "nodebuffer" }));
}

if (import.meta.main) {
  await runParser();
}

function parserCommand() {
  return import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath, parserArgument]
    : [process.execPath, join(import.meta.dir, "parser.ts")];
}

export function parseRoutingHeaders(headers: Uint8Array, clock: Clock) {
  return parseInChild(headers, clock, [...parserCommand(), "--routing"]);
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

type ParserChild = Pick<Bun.PipedSubprocess, "pid" | "exitCode" | "exited" | "stdout" | "kill">;
export type ParserCommand = Array<string> | ((raw: Uint8Array) => ParserChild);

export async function parseInChild(
  raw: Uint8Array,
  clock: Clock,
  command: ParserCommand = parserCommand(),
): Promise<ParsedMail> {
  if (raw.length > MAX_RAW) {
    throw new RangeError("Message too large");
  }
  try {
    const child =
      typeof command === "function"
        ? command(raw)
        : Bun.spawn(command, {
            stdin: raw,
            stdout: "pipe",
            stderr: "ignore",
            env: { PATH: "" },
          });
    const deadline = new AbortController();
    const kill = () => child.kill("SIGKILL");
    void clock.sleep(15_000, deadline.signal).then(kill, () => {});
    // Like the query runner, limit the parser's resident memory, including native allocations.
    const watchdog = setInterval(() => {
      try {
        const rss = /^VmRSS:\s*(\d+)/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf-8"));
        if (!rss || Number(rss[1]) > MAX_RSS_KIB) {
          kill();
        }
      } catch {
        kill();
      }
    }, 5);
    try {
      const [code, bytes] = await Promise.all([child.exited, new Response(child.stdout).bytes()]);
      if (code === 0 && bytes.length) {
        const result: unknown = deserialize(bytes);
        if (parsed(result)) {
          return result;
        }
      }
    } finally {
      deadline.abort();
      clearInterval(watchdog);
      if (child.exitCode === null) {
        kill();
        await child.exited;
      }
    }
  } catch {
    // An unavailable or failed parser must not put this object into an endless intake retry.
  }
  return failedMail(raw);
}
