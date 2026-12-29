import { hostHasPort, validImapInclude } from "@/inbox/imap-options";
import type { App } from "@/app";
import type { InboxStore } from "@/inbox/store";
import { deletedImport } from "@/inbox/store";
import type { BodyRules } from "@/inbox/body";
import { MAX_RAW } from "@/inbox/mime";
import type { createDelivery } from "@/inbox/deliver";
import type { InstanceSettingsReader } from "@/settings/instance";
import type { ImapImportInput, ImportJob } from "@/inbox/types";
import type { ImportDownloads, Progress, ImportPolicy } from "@/inbox/imap-import";
import { importImap } from "@/inbox/imap-import";
import { HttpError } from "@/server/response";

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
function folderData(state?: Progress, audience?: string) {
  return JSON.stringify({
    audience,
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
  app: Pick<App, "db" | "clock" | "logger">;
  ca?: Buffer;
  store: InboxStore;
  downloads: ImportDownloads;
  deliver: ReturnType<typeof createDelivery>;
  settings: InstanceSettingsReader;
}) {
  const { app, store, settings, deliver } = options;
  const { db, clock } = app;
  const now = () => clock.now().toISOString();
  let running: { uuid: string; controller: AbortController; done: Promise<void> } | undefined;
  let uploading = false;
  const emlBody: BodyRules = {
    limit: MAX_RAW,
    free: 0,
    busy: () => new HttpError(429, "Another import is in progress. Try again."),
    async enter() {
      const release = !running && !uploading && options.downloads.tryAcquire();
      if (!release) {
        return null;
      }
      uploading = true;
      return {
        // A download slot covers a whole message, including one of unknown length.
        grow: () => true,
        release() {
          uploading = false;
          release();
        },
      };
    },
  };
  let pending: { uuid: string; status: string; error: string; finished: string } | undefined;
  let latest: Progress | undefined;
  let audience: string | undefined;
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
        folderData(latest, audience),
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
  function jobs(uuid?: string, viewer?: string) {
    finalize();
    return db
      .query<
        Omit<ImportJob, "folders" | "failures" | "skipped" | "skipped_folders"> & {
          folders_json: string;
          failures_json: string;
        },
        Array<string>
      >(
        query +
          (viewer === undefined
            ? " WHERE 1"
            : " WHERE json_extract(j.folders_json,'$.audience')=?") +
          (uuid === undefined ? " ORDER BY j.id DESC LIMIT 20" : " AND j.uuid=?"),
      )
      .all(...(viewer === undefined ? [] : [viewer]), ...(uuid === undefined ? [] : [uuid]))
      .map(({ folders_json, failures_json, ...job }): ImportJob => ({
        ...job,
        imported: Number(job.imported),
        duplicates: Number(job.duplicates),
        failed: Number(job.failed),
        ...(job.status === "running" && latest ? latest : progress(folders_json, failures_json)),
      }));
  }
  function get(uuid: string, viewer?: string) {
    const job = jobs(uuid, viewer)[0];
    if (!job) {
      throw new HttpError(404, "Import not found");
    }
    return job;
  }
  async function run(
    uuid: string,
    input: ImapImportInput,
    signal: AbortSignal,
    policy?: ImportPolicy,
  ) {
    const error = await importImap(input, {
      db,
      clock,
      downloads: options.downloads,
      ca: options.ca,
      policy,
      signal,
      deliver,
      blockPrivate: () => settings.read()["webhooks.block_private_addresses"] !== false,
      save(p) {
        policy?.check();
        latest = p;
        db.run(
          "UPDATE inbox_import_jobs SET folders_json=?,imported=?,duplicates=?,failed=?,failures_json=?,updated_at=? WHERE uuid=?",
          [
            folderData(p, audience),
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
      error: cancelled
        ? ""
        : signal.reason === "disabled"
          ? "Inbox turned off. Turn it on and run the import again."
          : interrupted
            ? "interrupted; run it again"
            : error,
      finished: now(),
    };
    finalize();
  }
  function start(
    input: unknown,
    authorize?: (input: ImapImportInput, signal: AbortSignal) => ImportPolicy,
  ) {
    if (record(input) && typeof input.host === "string" && hostHasPort(input.host)) {
      throw new HttpError(400, "Use a host name or IP address and supply the port separately.");
    }
    if (!valid(input)) {
      throw new HttpError(400, "Invalid IMAP import");
    }
    store.checkActive();
    const controller = new AbortController();
    const policy = authorize?.(input, controller.signal);
    finalize();
    if (running) {
      throw new HttpError(409, "An import is running");
    }
    if (uploading) {
      throw emlBody.busy();
    }
    const jobAudience = policy?.audience;
    const uuid = crypto.randomUUID();
    const result = db.run(
      "INSERT INTO inbox_import_jobs(uuid,mailbox_id,status,host,username,created_at,updated_at,folders_json) SELECT ?,id,'running',?,?,?,?,? FROM inbox_mailboxes WHERE uuid=?",
      [
        uuid,
        input.host,
        input.username,
        now(),
        now(),
        folderData(undefined, jobAudience),
        input.mailbox,
      ],
    );
    if (!result.changes) {
      throw new HttpError(404, "Mailbox not found");
    }
    audience = jobAudience;
    const unsubscribe = settings.subscribe((next) => {
      if (next["inbox.enabled"] !== true) {
        controller.abort("disabled");
      }
    });
    const done = run(uuid, input, controller.signal, policy)
      .catch(() => app.logger.error(new Error("Cannot finish inbox import")))
      .finally(() => {
        unsubscribe();
        running = undefined;
      });
    running = { uuid, controller, done };
    return get(uuid);
  }
  return {
    start,
    emlBody,
    async eml(
      raw: Uint8Array,
      input: {
        mailbox: string;
        direction: "inbound" | "outbound";
        folder: "inbox" | "archive";
        read: boolean;
        starred: boolean;
        receivedAt?: Date;
      },
      recheck: () => void,
    ) {
      store.checkActive();
      recheck();
      if (!raw.length) {
        throw new HttpError(400, "Empty message");
      }
      const { message, thread, duplicate } = await deliver(raw, {
        ...input,
        imported: true,
        beforeCommit: recheck,
      }).catch((error: unknown) => {
        if (error === deletedImport) {
          throw new HttpError(409, "Message permanently deleted from this mailbox");
        }
        throw error;
      });
      return { message, thread, duplicate };
    },
    jobs,
    get,
    async cancel(uuid: string) {
      if (running?.uuid === uuid) {
        running.controller.abort("cancel");
        await running.done;
      }
      return get(uuid);
    },
    async stop() {
      running?.controller.abort("stop");
      await running?.done;
      finalize();
    },
  };
}
