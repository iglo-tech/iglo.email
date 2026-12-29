import { hostHasPort, validImapInclude, imapIncludes } from "@/inbox/imap-options";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { migrationHelp, runGeneration, heldSmoke } from "@/backup/generation-cli";
import { domainPreflight } from "@/inbox/domain-preflight";
import { createRealClock } from "@/clock";

function interrupted() {
  console.error("Stopped watching. Any accepted import keeps running on the server.");
  process.exit(130);
}
function record(value: unknown): value is {
  uuid?: unknown;
  status?: unknown;
  imported?: unknown;
  duplicates?: unknown;
  failed?: unknown;
  notice?: unknown;
  skipped?: unknown;
  skipped_folders?: unknown;
  error?: unknown;
  skip_reason?: unknown;
  total?: unknown;
  folders?: unknown;
  failures?: unknown;
  name?: unknown;
  reason?: unknown;
  folder?: unknown;
  uid?: unknown;
  data?: unknown;
  address?: unknown;
  aliases?: unknown;
  code?: unknown;
  message?: unknown;
} {
  return !!value && typeof value === "object";
}
function readJob(value: unknown) {
  if (
    !record(value) ||
    typeof value.uuid !== "string" ||
    typeof value.status !== "string" ||
    typeof value.imported !== "number" ||
    typeof value.duplicates !== "number" ||
    typeof value.failed !== "number" ||
    typeof value.skipped !== "number" ||
    !Array.isArray(value.skipped_folders) ||
    typeof value.error !== "string"
  ) {
    throw new Error("Invalid import response");
  }
  return {
    notice: typeof value.notice === "string" ? value.notice : "",
    uuid: value.uuid,
    status: value.status,
    imported: value.imported,
    duplicates: value.duplicates,
    failed: value.failed,
    skipped: value.skipped,
    skippedFolders: value.skipped_folders.filter(
      (x: unknown): x is string => typeof x === "string",
    ),
    error: value.error,
    issues: [
      ...(Array.isArray(value.folders) ? value.folders : []).flatMap((f: unknown) => {
        if (!record(f) || typeof f.name !== "string") {
          return [];
        }
        const name = JSON.stringify(f.name),
          issues = [];
        if (typeof f.skip_reason === "string") {
          const count = typeof f.total === "number" ? f.total : "unknown";
          issues.push(name + " (" + count + " messages) " + f.skip_reason);
        }
        if (typeof f.skipped === "number") {
          issues.push(name + " (" + f.skipped + " skipped)");
        }
        if (typeof f.error === "string") {
          issues.push(name + " " + f.error);
        }
        return issues;
      }),
      ...(Array.isArray(value.failures) ? value.failures : []).flatMap((f: unknown) =>
        record(f) &&
        typeof f.folder === "string" &&
        typeof f.uid === "number" &&
        typeof f.reason === "string"
          ? [JSON.stringify(f.folder) + " UID " + f.uid + " " + f.reason]
          : [],
      ),
    ],
  };
}
async function password() {
  if (process.env.IMAP_PASSWORD) {
    return process.env.IMAP_PASSWORD;
  }
  if (!process.stdin.isTTY) {
    throw new Error("Set IMAP_PASSWORD or use a terminal");
  }
  const prompt = createInterface({
    input: process.stdin,
    terminal: true,
    output: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
  });
  process.stderr.write("IMAP password: ");
  const abort = new AbortController();
  prompt.once("SIGINT", () => abort.abort());
  try {
    return await prompt.question("", { signal: abort.signal });
  } finally {
    prompt.close();
    process.stderr.write("\n");
  }
}

export async function runInbox(args: Array<string>) {
  if (args[0] === "__held-smoke" || (args[0] === "migrate" && !args.includes("--help"))) {
    try {
      if (args[0] === "__held-smoke") {
        await heldSmoke();
      } else {
        console.log(JSON.stringify(runGeneration(args.slice(1))));
      }
    } catch {
      throw new Error(
        "Offline inbox migration refused. Check the stopped generation, backup, plan, private approvals and recovery state.",
      );
    }
    return;
  }
  const preflight = "iglo.email inbox domain-preflight --backup <whole-backup>";
  if (args[0] === "domain-preflight" && !args.includes("--help")) {
    if (args.length !== 3 || args[1] !== "--backup" || !args[2]?.trim()) {
      throw new Error("Usage: " + preflight);
    }
    try {
      console.log(JSON.stringify(domainPreflight(args[2], createRealClock())));
    } catch {
      throw new Error(
        "Domain preflight failed. Supply a complete, sealed whole backup with compatible inbox schemas.",
      );
    }
    return;
  }
  const usage = new Error(
    "Usage: iglo.email inbox import-imap --url <project URL> --mailbox <address, alias or UUID> --host <host> --user <user> [--port 993] [--include " +
      imapIncludes.join(",") +
      "]\n       " +
      preflight +
      "\n       " +
      migrationHelp +
      "\nDrafts are imported as received mail in archive.\nSet IGLO_API_TOKEN to name:token with inbox:manage. Address and alias lookup also need inbox:get. Use a mailbox UUID to skip lookup. Set IMAP_PASSWORD or enter it at the hidden prompt.",
  );
  if (args.includes("--help")) {
    console.log(usage.message);
    return;
  }
  if (args.shift() !== "import-imap") {
    throw usage;
  }
  const string = { type: "string" } as const;
  let values;
  try {
    values = parseArgs({
      args,
      options: {
        url: string,
        mailbox: string,
        host: string,
        user: string,
        port: string,
        include: string,
      },
    }).values;
  } catch {
    throw usage;
  }
  const { url, mailbox, host, user, port } = values;
  if (!url || !mailbox || !host || !user || !URL.canParse(url)) {
    throw usage;
  }
  if (hostHasPort(host)) {
    throw new Error(
      "Use a host name or IP address for --host and supply the port separately with --port.",
    );
  }
  const include = values.include?.split(",").map((s) => s.trim());
  if (include && !include.every(validImapInclude)) {
    throw usage;
  }
  const root = new URL(url);
  if (
    root.username ||
    root.password ||
    (root.protocol !== "https:" &&
      !(root.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(root.hostname)))
  ) {
    throw new Error("Use an HTTPS project URL or local loopback");
  }
  const token = process.env.IGLO_API_TOKEN;
  if (!token || !/^.+:.+$/.test(token)) {
    throw new Error("Set IGLO_API_TOKEN to name:token");
  }
  const headers = {
    authorization: "Basic " + Buffer.from(token).toString("base64"),
    "content-type": "application/json",
  };
  let revision: string | null = null;
  async function call(path: string, body?: unknown) {
    const endpoint = new URL("/api/inbox/" + path, root);
    const init: RequestInit = { headers, redirect: "error" };
    if (body) {
      if (revision !== null) {
        endpoint.searchParams.set("revision", revision);
      }
      init.method = "POST";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(endpoint, init).catch(() => {
      throw new Error("Cannot reach project");
    });
    if (!response.ok) {
      if (response.status === 403 || response.status === 401) {
        const error: unknown = await response.json().catch(() => null);
        if (response.status === 401 || (record(error) && error.code === "invalid_credentials")) {
          throw new Error("Check IGLO_API_TOKEN (name:token) and the project URL.");
        }
        if (record(error) && error.message === "Import scope unavailable") {
          throw new Error(
            "This project cannot verify the IMAP account. Ask the instance owner to import unclassified history.",
          );
        }
        throw new Error(
          path === "mailboxes"
            ? "Use a mailbox UUID or grant inbox:get for address lookup."
            : "Grant inbox:manage to the API user.",
        );
      }
      if (response.status === 409 && path === "import/imap") {
        const error: unknown = await response.json().catch(() => null);
        if (!record(error) || error.message !== "An import is running") {
          throw new Error(
            "Inbox access changed or the import conflicted. Check the project and mailbox before starting again.",
          );
        }
        throw new Error(
          "An import is already running. Check progress with GET /api/inbox/import/jobs on this project.",
        );
      }
      if (response.status === 404 && (path === "mailboxes" || path === "import/jobs")) {
        throw new Error("Check the project URL and make sure the inbox is turned on.");
      }
      if (response.status === 404 && path === "import/imap") {
        throw new Error("Check --mailbox, the project URL and whether the inbox is turned on.");
      }
      if (response.status === 404 && path.startsWith("import/jobs/")) {
        throw new Error(
          "Import status is unavailable. Check that the inbox is turned on. If it was switched off, run the import again to resume.",
        );
      }
      throw new Error("Inbox request failed (HTTP " + response.status + ")");
    }
    const answer: unknown = await response.json().catch(() => null);
    if (!record(answer)) {
      throw new Error("Invalid project response");
    }
    if (path === "mailboxes" || path === "import/jobs") {
      revision = response.headers.get("X-Inbox-Revision");
    }
    return answer.data;
  }
  let uuid = mailbox;
  if (mailbox.includes("@")) {
    const boxes = await call("mailboxes");
    const matches = (entry: unknown) => record(entry) && entry.address === mailbox.toLowerCase();
    const match: unknown = Array.isArray(boxes)
      ? boxes.find(
          (m: unknown) =>
            matches(m) || (record(m) && Array.isArray(m.aliases) && m.aliases.some(matches)),
        )
      : null;
    if (!record(match) || typeof match.uuid !== "string") {
      throw new Error("Mailbox not found. Check --mailbox and the project URL.");
    }
    uuid = match.uuid;
  } else {
    // A UUID needs only inbox:manage. The jobs endpoint returns the same scope revision.
    await call("import/jobs");
  }
  const secret = await password();
  const clock = createRealClock();
  process.once("SIGINT", interrupted);
  try {
    let job = readJob(
      await call("import/imap", {
        mailbox: uuid,
        include,
        host,
        username: user,
        password: secret,
        port: Number(port ?? 993),
      }),
    );
    const print = () =>
      console.log(
        job.uuid,
        job.status,
        job.imported,
        "imported,",
        job.duplicates,
        "duplicates,",
        job.failed,
        "failed,",
        job.skipped,
        "skipped",
      );
    print();
    while (job.status === "running") {
      await clock.sleep(1000);
      job = readJob(await call("import/jobs/" + job.uuid));
      print();
    }
    if (job.notice) {
      console.log(job.notice);
    }
    if (job.skippedFolders.length) {
      console.log("Skipped folders", JSON.stringify(job.skippedFolders));
    }
    for (const issue of job.issues) {
      console.error(issue);
    }
    if (job.error) {
      console.error(job.error);
    }
    if (job.status !== "completed" || job.failed) {
      switch (job.error) {
        case "IMAP authentication failed":
          console.error(
            "Check --user and the IMAP password. Your provider may require an app password.",
          );
          break;
        case "IMAP address refused":
          console.error("Check --host. Use an IMAP server address allowed by this instance.");
          break;
        case "No selectable IMAP folders":
          console.error("Check that the account has IMAP access to at least one folder.");
          break;
        case "IMAP connection failed":
          console.error("Check --host, --port and the server's TLS certificate.");
          break;
        default:
          if (job.issues.some((issue) => issue.endsWith("Message exceeds 40 MiB"))) {
            console.error("Messages over 40 MiB cannot be imported.");
            break;
          }
          console.error(
            "Run the import again to continue with remaining messages and retry failures.",
          );
      }
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", interrupted);
  }
}
