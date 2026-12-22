import { validImapInclude } from "@/inbox/imap-options";
import type { App } from "@/app";
import { Router } from "@/server/router";
import type { InboxStore } from "@/inbox/store";
import type { createDelivery } from "@/inbox/deliver";
import type { Authentication } from "@/users/auth";
import type { InstanceAccess } from "@/inbox/api";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { ImapImportInput, ImportJob } from "@/inbox/types";
import type { ImportDownloads, Progress } from "@/inbox/imap-import";
import { importImap } from "@/inbox/imap-import";
import { HttpError, ok } from "@/server/response";
import { readBodyBytes } from "@/users/input";
import type { Middleware, RequestContext } from "@/server/context";

function record(value: unknown): value is {
  host?: unknown;
  username?: unknown;
  password?: unknown;
  port?: unknown;
  mailbox?: unknown;
  include?: unknown;
  folders?: unknown;
  notice?: unknown;
  skipped?: unknown;
  skipped_folders?: unknown;
  name?: unknown;
  total?: unknown;
  processed?: unknown;
  folder?: unknown;
  uid?: unknown;
  reason?: unknown;
  error?: unknown;
  skip_reason?: unknown;
} {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function field(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);
}
function valid(value: unknown): value is ImapImportInput {
  if (!record(value)) {
    return false;
  }
  const { host, mailbox, username, password, port, include } = value;
  return (
    field(host) &&
    /^[a-zA-Z0-9.:-]+$/.test(host) &&
    field(mailbox) &&
    field(username) &&
    field(password) &&
    (port === undefined ||
      (typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535)) &&
    (include === undefined || (Array.isArray(include) && include.every(validImapInclude)))
  );
}
function parse(bytes: Buffer) {
  const invalid = new HttpError(400, "Invalid IMAP import");
  let input: unknown;
  try {
    input = JSON.parse(bytes.toString());
  } catch {
    throw invalid;
  }
  if (!valid(input)) {
    throw invalid;
  }
  return input;
}
function folderData(state?: Progress) {
  return JSON.stringify({
    notice: state?.notice,
    folders: state?.folders ?? [],
    skipped: state?.skipped ?? 0,
    skipped_folders: state?.skipped_folders ?? [],
  });
}
function progress(foldersJson: string, failuresJson: string) {
  const data: unknown = JSON.parse(foldersJson),
    failures: unknown = JSON.parse(failuresJson);
  const { folders, skipped, skipped_folders } = record(data)
    ? data
    : { folders: data, skipped: 0, skipped_folders: [] };
  if (
    !Array.isArray(folders) ||
    !Array.isArray(failures) ||
    typeof skipped !== "number" ||
    !Array.isArray(skipped_folders)
  ) {
    throw new Error("Invalid import progress");
  }
  const result = {
    skipped,
    skipped_folders: skipped_folders.map((name: unknown) => {
      if (typeof name !== "string") {
        throw new Error("Invalid skipped folder");
      }
      return name;
    }),
    folders: folders.map((row: unknown) => {
      if (
        !record(row) ||
        typeof row.name !== "string" ||
        typeof row.processed !== "number" ||
        !(row.total === null || typeof row.total === "number")
      ) {
        throw new Error("Invalid folder");
      }
      const folder = {
        name: row.name,
        processed: row.processed,
        total: row.total,
      };
      const base = typeof row.skipped === "number" ? { ...folder, skipped: row.skipped } : folder;
      const entry =
        typeof row.skip_reason === "string" ? { ...base, skip_reason: row.skip_reason } : base;
      return typeof row.error === "string" ? { ...entry, error: row.error } : entry;
    }),
    failures: failures.flatMap((row: unknown) => {
      if (!record(row) || typeof row.folder !== "string" || typeof row.uid !== "number") {
        return [];
      }
      return {
        folder: row.folder,
        uid: row.uid,
        reason: typeof row.reason === "string" ? row.reason : "Message unavailable",
      };
    }),
  };
  return record(data) && typeof data.notice === "string"
    ? { ...result, notice: data.notice }
    : result;
}

export function createInboxImport(options: {
  app: App;
  store: InboxStore;
  slug: string;
  downloads: ImportDownloads;
  router: Router;
  auth: Authentication;
  deliver: ReturnType<typeof createDelivery>;
  instance: InstanceAccess | undefined;
  settings: InstanceSettingsReader;
}) {
  const { app, store, auth, instance, settings, deliver } = options;
  const { db, clock } = app;
  const now = () => clock.now().toISOString();
  let running: { uuid: string; controller: AbortController; done: Promise<void> } | undefined;
  let pending: { uuid: string; status: string; error: string; finished: string } | undefined;
  let latest: Progress | undefined;
  function finalize() {
    if (!pending) {
      return;
    }
    const { uuid, status, error, finished } = pending;
    db.run(
      "UPDATE inbox_import_jobs SET status=?,error=?,updated_at=?,finished_at=?,folders_json=?,imported=?,duplicates=?,failed=?,failures_json=? WHERE uuid=? AND status='running'",
      [
        status,
        error,
        finished,
        finished,
        folderData(latest),
        latest?.imported ?? 0,
        latest?.duplicates ?? 0,
        latest?.failed ?? 0,
        JSON.stringify(latest?.failures ?? []),
        uuid,
      ],
    );
    latest = undefined;
    pending = undefined;
  }
  const query = `SELECT j.uuid,b.uuid mailbox_uuid,j.status,j.host,j.username,j.folders_json,
 j.imported,j.duplicates,j.failed,j.failures_json,j.error,j.created_at,j.finished_at
 FROM inbox_import_jobs j JOIN inbox_mailboxes b ON b.id=j.mailbox_id`;
  function jobs(uuid?: string) {
    finalize();
    return db
      .query<
        Omit<ImportJob, "folders" | "failures" | "skipped" | "skipped_folders"> & {
          folders_json: string;
          failures_json: string;
        },
        Array<string>
      >(query + (uuid === undefined ? " ORDER BY j.id DESC LIMIT 20" : " WHERE j.uuid=?"))
      .all(...(uuid === undefined ? [] : [uuid]))
      .map(({ folders_json, failures_json, ...job }): ImportJob => ({
        ...job,
        imported: Number(job.imported),
        duplicates: Number(job.duplicates),
        failed: Number(job.failed),
        ...(job.status === "running" && latest ? latest : progress(folders_json, failures_json)),
      }));
  }
  function get(uuid: string) {
    const job = jobs(uuid)[0];
    if (!job) {
      throw new HttpError(404, "Import not found");
    }
    return job;
  }
  async function run(uuid: string, input: ImapImportInput, signal: AbortSignal) {
    const error = await importImap(input, {
      db,
      clock,
      downloads: options.downloads,
      signal,
      deliver,
      blockPrivate: () => settings.read()["webhooks.block_private_addresses"] !== false,
      save(p) {
        latest = p;
        db.run(
          "UPDATE inbox_import_jobs SET folders_json=?,imported=?,duplicates=?,failed=?,failures_json=?,updated_at=? WHERE uuid=?",
          [
            folderData(p),
            p.imported,
            p.duplicates,
            p.failed,
            JSON.stringify(p.failures),
            now(),
            uuid,
          ],
        );
      },
    }).catch(() => "Import failed");
    const cancelled = signal.reason === "cancel";
    const interrupted = signal.aborted && !cancelled;
    pending = {
      uuid,
      status: cancelled ? "cancelled" : interrupted || error ? "failed" : "completed",
      error: cancelled ? "" : interrupted ? "interrupted; run it again" : error,
      finished: now(),
    };
    finalize();
  }
  function start(input: ImapImportInput) {
    store.checkActive();
    finalize();
    if (running) {
      throw new HttpError(409, "An import is running");
    }
    const uuid = crypto.randomUUID();
    const result = db.run(
      "INSERT INTO inbox_import_jobs(uuid,mailbox_id,status,host,username,created_at,updated_at) SELECT ?,id,'running',?,?,?,? FROM inbox_mailboxes WHERE uuid=?",
      [uuid, input.host, input.username, now(), now(), input.mailbox],
    );
    if (!result.changes) {
      throw new HttpError(404, "Mailbox not found");
    }
    const controller = new AbortController();
    const done = run(uuid, input, controller.signal)
      .catch(() => app.logger.error(new Error("Cannot finish inbox import")))
      .finally(() => {
        running = undefined;
      });
    running = { uuid, controller, done };
    return get(uuid);
  }
  function mount(
    router: Router,
    path: string,
    guard: Middleware,
    revalidate: (context: RequestContext) => void,
  ) {
    router.route(
      "POST",
      path + "/imap",
      async (context) => {
        const bytes = await readBodyBytes(context.request);
        revalidate(context);
        return ok(start(parse(bytes)));
      },
      guard,
    );
    router.route("GET", path + "/jobs", () => ok(jobs()), guard);
    router.route("GET", path + "/jobs/:uuid", (c) => ok(get(c.params.uuid ?? "")), guard);
    router.route(
      "DELETE",
      path + "/jobs/:uuid",
      async (c) => {
        const uuid = c.params.uuid ?? "";
        if (running?.uuid === uuid) {
          running.controller.abort("cancel");
          await running.done;
        }
        return ok(get(uuid));
      },
      guard,
    );
  }
  const mounted = new Router();
  const authorize = (request: Request) => {
    if (!instance) {
      throw new HttpError(404);
    }
    instance.auth().authorize(request);
  };
  mount(options.router, "/api/inbox/import", auth.middleware("inbox:manage"), (c) =>
    auth.revalidate(c, "inbox:manage"),
  );
  mount(
    mounted,
    "/api/instance/inbox/projects/" + options.slug + "/import",
    (c, next) => {
      authorize(c.request);
      return next();
    },
    (c) => authorize(c.request),
  );
  return {
    handle: (request: Request, peer: string) => mounted.handle(app, request, peer),
    async stop() {
      running?.controller.abort("stop");
      await running?.done;
      finalize();
    },
  };
}
