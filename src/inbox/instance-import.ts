import { createInboxImport } from "@/inbox/import-routes";
import {
  accountBinding,
  hasImportAuthority,
  importBinding,
  importEvidence,
} from "@/inbox/instance-import-proof";
import type { ImportAuthority } from "@/inbox/instance-import-proof";
import type { ImapSource } from "@/inbox/imap-import";
import { localAddress } from "@/inbox/native-sender";
import type { Evidence } from "@/inbox/evidence";
import type { InboxScope } from "@/inbox/scope";
import { visibleMessage } from "@/inbox/scope";
import { domainRevision, resolveDomain } from "@/projects/domains";
import { deletedImport } from "@/inbox/store";
import { RawChecks } from "@/inbox/files";
import { MAX_RAW } from "@/inbox/mime";
import { HttpError } from "@/server/response";

type Selected = Parameters<ReturnType<typeof createInboxImport>["eml"]>[1];
interface Grant {
  scope: InboxScope;
  revalidate(): void;
}
type Options = Parameters<typeof createInboxImport>[0] & {
  assertWritable(): void;
  authority?: ImportAuthority;
};
type Item = { raw: Uint8Array; input: Selected; imap?: Source };
type Source = { account: string; source: ImapSource };

export function createInstanceImport(options: Options) {
  const legacy = createInboxImport(options);
  const { store, authority } = options;
  const { db } = store;
  if (options.app.db !== db) {
    throw new Error("Import database mismatch");
  }
  function project(evidence: Evidence) {
    if (evidence.state !== "complete") {
      return null;
    }
    const projects = new Set(
      evidence.matches.map(({ recipient }) => {
        const match = localAddress(recipient);
        return match && resolveDomain(db, match.domain)?.id;
      }),
    );
    return projects.size === 1 ? (projects.values().next().value ?? null) : null;
  }
  function forGrant(grant: Grant) {
    const { scope } = grant;
    const revision = domainRevision(db);
    function check() {
      store.checkActive();
      grant.revalidate();
      if (domainRevision(db) !== revision) {
        throw new HttpError(409, "Domain assignments changed");
      }
    }
    function writable() {
      check();
      options.assertWritable();
    }
    function authorize(evidence: Evidence) {
      const id = project(evidence);
      if (scope.kind === "project" && scope.id !== id) {
        throw new HttpError(403, "Import scope unavailable");
      }
      return id;
    }
    function accessible(message: string) {
      if (scope.kind === "project" && !visibleMessage(db, scope, message)) {
        throw new HttpError(403, "Import scope unavailable");
      }
    }
    function inspect(raw: Uint8Array, input: Selected, imap?: Source) {
      check();
      if (!raw.length || raw.length > MAX_RAW) {
        throw new HttpError(400, "Invalid original size");
      }
      const { mailbox, direction, folder, read, starred, receivedAt } = input;
      if (
        !mailbox ||
        !["inbound", "outbound"].includes(direction) ||
        !["archive", "inbox"].includes(folder) ||
        typeof read !== "boolean" ||
        typeof starred !== "boolean" ||
        (receivedAt !== undefined && !Number.isFinite(receivedAt.getTime()))
      ) {
        throw new HttpError(400, "Invalid import metadata");
      }
      const digest = Bun.SHA256.hash(raw, "hex");
      const binding = importBinding(mailbox, direction, digest, imap);
      const evidence = importEvidence(authority, binding, imap ? "imap" : "eml", digest);
      const id = authorize(evidence);
      const checkpoint = Bun.SHA256.hash(
        JSON.stringify([binding, folder, read, starred, receivedAt, evidence, revision, id]),
        "hex",
      );
      return { id, evidence, checkpoint, digest };
    }
    async function copy(
      raw: Uint8Array,
      input: Selected,
      recheck: () => void,
      imap?: Source,
      expected?: string,
    ) {
      writable();
      recheck();
      const { mailbox, direction, folder, read, starred, receivedAt } = input;
      const meta: Selected = {
        mailbox,
        direction,
        folder,
        read,
        starred,
      };
      if (receivedAt) {
        meta.receivedAt = new Date(receivedAt);
      }
      const { evidence, checkpoint } = inspect(raw, meta, imap);
      if (expected !== undefined && checkpoint !== expected) {
        throw new HttpError(409, "Import source changed");
      }
      const result = await options.deliver(raw, {
        ...meta,
        imported: true,
        evidence,
        beforeReplay: accessible,
        beforeCommit() {
          writable();
          recheck();
          authorize(evidence);
        },
      });
      check();
      accessible(result.message);
      return result;
    }
    function viewer() {
      check();
      return scope.kind === "owner" ? undefined : JSON.stringify([scope.id, revision]);
    }
    function get(uuid: string) {
      return legacy.get(uuid, viewer());
    }
    function checkAuthority() {
      check();
      if (scope.kind === "project" && !hasImportAuthority(authority)) {
        throw new HttpError(403, "Import scope unavailable");
      }
    }
    return {
      emlBody: legacy.emlBody,
      checkAuthority,
      async dryRun(
        items: AsyncIterable<Item> | Iterable<Item>,
        onCheckpoint?: (checkpoint: string) => void,
      ) {
        const totals = { messages: 0, bytes: 0, ownerOnly: 0, proven: 0, replays: 0, deleted: 0 };
        const manifest = new Bun.SHA256();
        const checks = new RawChecks();
        for await (const { raw, input, imap } of items) {
          const { checkpoint, id, evidence, digest } = inspect(raw, input, imap);
          const state = store.copyState(checks, input.mailbox, digest);
          if (state.kind === "mailbox_deleted") {
            throw new HttpError(404, "Mailbox not found");
          }
          if (state.kind === "present" || state.kind === "duplicate") {
            accessible(state.uuid);
            totals.replays++;
          }
          totals.deleted += Number(state.kind === "deleted");
          totals.messages++;
          totals.bytes += raw.length;
          totals.ownerOnly += Number(!id);
          totals.proven += Number(evidence.state === "complete");
          manifest.update(checkpoint);
          onCheckpoint?.(checkpoint);
        }
        check();
        return { ...totals, digest: manifest.digest("hex") };
      },
      async eml(raw: Uint8Array, input: Selected, recheck: () => void, expected?: string) {
        const { message, thread, duplicate } = await copy(
          raw,
          input,
          recheck,
          undefined,
          expected,
        ).catch((error: unknown) => {
          if (error === deletedImport) {
            throw new HttpError(409, "Message permanently deleted from this mailbox");
          }
          throw error;
        });
        return { message, thread, duplicate };
      },
      start(input: unknown) {
        writable();
        return legacy.start(input, (accountInput, signal) => {
          const account = accountBinding(accountInput);
          if (scope.kind === "project") {
            authorize(importEvidence(authority, account, "imap-account", null));
          }
          function active() {
            signal.throwIfAborted();
            writable();
          }
          return {
            audience: viewer() ?? "owner",
            check: active,
            copy(raw, meta, source) {
              if (
                !meta.direction ||
                (meta.folder !== "archive" && meta.folder !== "inbox") ||
                !meta.receivedAt
              ) {
                throw new Error("Missing IMAP metadata");
              }
              return copy(
                raw,
                {
                  mailbox: accountInput.mailbox,
                  direction: meta.direction,
                  folder: meta.folder,
                  receivedAt: meta.receivedAt,
                  read: !!meta.read,
                  starred: !!meta.starred,
                },
                active,
                { account, source },
              );
            },
          };
        });
      },
      jobs() {
        return legacy.jobs(undefined, viewer());
      },
      get,
      async cancel(uuid: string) {
        writable();
        get(uuid);
        await legacy.cancel(uuid);
        return get(uuid);
      },
    };
  }
  return { forGrant, stop: () => legacy.stop() };
}
