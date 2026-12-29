import { Button, Checkbox, Select } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Mailbox } from "@/inbox/types";
import { errorText, uploadOriginal } from "@/web/inbox/lib/api";
import { matchFiles, originalBytes, SelectionError } from "@/web/inbox/lib/eml";
import type { EmlFields, Original } from "@/web/inbox/lib/eml";
import { invalidateProject, keys } from "@/web/inbox/lib/queries";

interface Plan {
  items: Array<Original & { checkpoint: string }>;
  owner: number;
  replays: number;
  deleted: number;
}
const fileClass =
  "mt-1 block w-full min-w-0 truncate text-sm text-kumo-subtle file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-kumo-line file:px-3 file:py-2 file:text-kumo-default max-md:file:min-h-11";
export function SelectedMail({ mailboxes }: { mailboxes: ReadonlyArray<Mailbox> }) {
  const client = useQueryClient();
  const [mailbox, setMailbox] = useState(mailboxes[0]?.uuid ?? "");
  const [files, setFiles] = useState<Array<File>>([]);
  const [manifest, setManifest] = useState<File>();
  const [fields, setFields] = useState<EmlFields>({
    direction: "inbound",
    folder: "inbox",
    read: false,
    starred: false,
  });
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  function reset() {
    setPlan(undefined);
    setProblem("");
    setStatus("");
  }
  function edit(edit: Partial<EmlFields>) {
    reset();
    setFields({ ...fields, ...edit });
  }
  const box = mailboxes.find((item) => item.uuid === mailbox);
  async function run(approved?: Plan) {
    if (controller.current || !box || !files.length) {
      return;
    }
    const work = new AbortController();
    controller.current = work;
    const { signal } = work;
    setBusy(true);
    reset();
    let added = 0,
      duplicates = 0;
    try {
      if (approved) {
        for (const item of approved.items) {
          signal.throwIfAborted();
          setStatus(`Importing ${added + duplicates + 1} of ${files.length}…`);
          const { bytes, digest } = await originalBytes(item.file);
          if (digest !== item.digest) {
            throw new SelectionError("A file changed. Select the originals again.");
          }
          signal.throwIfAborted();
          const result = await uploadOriginal(mailbox, item.fields, bytes, signal, item.checkpoint);
          if (!("duplicate" in result)) {
            throw new SelectionError("The server did not confirm the import.");
          }
          if (result.duplicate) {
            duplicates++;
          } else {
            added++;
          }
        }
        setStatus(`Finished. ${added} added to ${box.address}, ${duplicates} already present.`);
      } else {
        setStatus("Checking files on this device…");
        const originals = await matchFiles(files, manifest, fields, signal);
        const next: Plan = { items: [], owner: 0, replays: 0, deleted: 0 };
        for (const item of originals) {
          signal.throwIfAborted();
          setStatus(`Checking ${next.items.length + 1} of ${files.length} with the server…`);
          const { bytes, digest } = await originalBytes(item.file);
          if (digest !== item.digest) {
            throw new SelectionError("A file changed. Select the originals again.");
          }
          signal.throwIfAborted();
          const result = await uploadOriginal(mailbox, item.fields, bytes, signal);
          if (!("checkpoint" in result)) {
            throw new SelectionError("The server did not confirm the preflight.");
          }
          next.items.push({ ...item, checkpoint: result.checkpoint });
          next.owner += result.owner_only;
          next.replays += result.replays;
          next.deleted += result.deleted;
        }
        setPlan(next);
        setStatus(
          `${files.length} checked for ${box.address}. ${next.owner} owner-only, ${next.replays} already present, ${next.deleted} permanently deleted.`,
        );
        if (next.deleted) {
          setProblem(
            "Remove permanently deleted messages from the selection and metadata, then check again.",
          );
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        setStatus(
          approved
            ? `${added} added, ${duplicates} already present. Check again to resume safely.`
            : "Nothing imported.",
        );
        setProblem(error instanceof SelectionError ? error.message : errorText(error));
      }
    } finally {
      controller.current = null;
      setBusy(false);
      if (approved) {
        void invalidateProject(client, "");
        void client.invalidateQueries({ queryKey: keys.summary });
      }
    }
  }
  return (
    <details className="mb-6 rounded-xl border border-kumo-line">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">
        Import selected EML files
      </summary>
      <div className="space-y-4 px-4 pb-4 text-sm">
        <p className="text-kumo-subtle">
          Choose original messages and optional JSON metadata. Preflight uploads them for checking.
          Nothing is imported until you confirm. No email is sent.
        </p>
        <fieldset disabled={busy} className="grid min-w-0 gap-4 md:grid-cols-2">
          <label className="min-w-0">
            EML files
            <input
              type="file"
              multiple
              accept=".eml,message/rfc822"
              className={fileClass}
              onChange={(event) => {
                reset();
                setFiles(Array.from(event.target.files ?? []));
              }}
            />
          </label>
          <label className="min-w-0">
            Metadata JSON (optional)
            <input
              type="file"
              accept=".json,application/json"
              className={fileClass}
              onChange={(event) => {
                reset();
                setManifest(event.target.files?.[0]);
              }}
            />
          </label>
          <Select
            label="Destination mailbox"
            className="w-full max-md:h-11"
            disabled={busy}
            value={mailbox}
            items={Object.fromEntries(mailboxes.map((item) => [item.uuid, item.address]))}
            onValueChange={(value: string | null) => {
              if (value) {
                reset();
                setMailbox(value);
              }
            }}
          />
          {manifest ? (
            <p className="self-end text-kumo-subtle">
              One record per original, matched by SHA-256 and size. Each record supplies its own
              flags, folder, direction and receipt time.
            </p>
          ) : (
            <>
              <Select
                label="Direction"
                className="w-full max-md:h-11"
                disabled={busy}
                value={fields.direction}
                items={{ inbound: "Received", outbound: "Sent" }}
                onValueChange={(value: string | null) => {
                  if (value === "inbound" || value === "outbound") {
                    edit({ direction: value });
                  }
                }}
              />
              <Select
                label="Folder"
                className="w-full max-md:h-11"
                disabled={busy}
                value={fields.folder}
                items={{ inbox: "Inbox", archive: "Archive" }}
                onValueChange={(value: string | null) => {
                  if (value === "inbox" || value === "archive") {
                    edit({ folder: value });
                  }
                }}
              />
              <div className="flex items-end gap-4 pb-2">
                <Checkbox
                  label="Read"
                  disabled={busy}
                  checked={fields.read}
                  onCheckedChange={(read) => edit({ read })}
                />
                <Checkbox
                  label="Starred"
                  disabled={busy}
                  checked={fields.starred}
                  onCheckedChange={(starred) => edit({ starred })}
                />
              </div>
              <p className="text-kumo-subtle md:col-span-2">
                These settings apply to all selected files. Without metadata, the import time is
                used when the message date is missing or invalid.
              </p>
            </>
          )}
        </fieldset>
        {status && (
          <p role="status" className="break-words">
            {status}
          </p>
        )}
        {problem && (
          <p role="alert" className="break-words text-kumo-danger">
            {problem}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <Button
            variant={plan ? "secondary" : "primary"}
            className="max-md:h-11"
            disabled={busy || !files.length || !box}
            onClick={() => void run()}
          >
            Preflight files
          </Button>
          {plan && !plan.deleted && (
            <Button
              variant="primary"
              className="max-md:h-11"
              disabled={busy || !box}
              onClick={() => void run(plan)}
            >
              Import {files.length} {files.length === 1 ? "message" : "messages"}
            </Button>
          )}
        </div>
      </div>
    </details>
  );
}
