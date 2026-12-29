# Offline inbox migration

Use this procedure on a private rehearsal first. A successful migration moves
all legacy project mail to one instance store. Every explicit domain assignment
can disclose historical messages to that project's users. Incomplete evidence
stays owner-only. Keep the instance held and offline until the target release
supports the shared store across all consumers. Never start an older binary on
the new generation.

## Before stopping

1. Retain the previous executable and record its SHA-256. Keep a separate
   verified backup and a recovery plan for any external dependencies.
2. Plan downtime. Disable automatic restarts. Stop the server, importers,
   maintenance commands, backup jobs and every other writer. Finish SQLite
   recovery using the matching old release before taking the final backup.
   Never discard journals, WAL files or shared memory by hand.
3. Put the data directory on a filesystem that supports directory fsync and
   Linux atomic directory exchange. Its parent must be writable and private.
   Reserve the sibling names ending in `.inbox-generation`,
   `.inbox-generation.retirement` and `.inbox-migration`. Keep the backup,
   approvals and binaries outside all of these trees and the data directory.
   Reserve space for the original, copy, backup, rehearsals, quarantine and
   SQLite temporary index and sort files. Set `SQLITE_TMPDIR` to a private
   disk-backed directory with enough free space. The space check estimates
   two project database lengths for index and sort work. Actual use varies.
4. Take a new **whole** backup of the stopped state. Run the existing
   [domain preflight](design/16-inbox.md#offline-domain-preflight) and review
   routes, domain history and disclosure counts with the responsible owners.
   Reconcile missing references and pending work. The diagnostic only
   describes the available evidence. It cannot authorize disclosure.

```sh
umask 077
iglo.email backup --data-dir "$DATA" --output "$WHOLE"
iglo.email backup --verify "$WHOLE"
iglo.email inbox domain-preflight --backup "$WHOLE" > inventory.json
```

## Plan and approvals

Create each JSON input as a private regular UTF-8 file owned by the operator
with mode 0600, no links and no duplicate or extra fields. Keep reports
private too. Replace all example hashes with lowercase 64-digit SHA-256
values. A plan for two projects might look like this.

```json
{
  "version": 1,
  "projects": [{"slug":"main"},{"slug":"sales"}],
  "mappings": [
    {"domain":"example.test","project":"sales"},
    {"domain":"old.example.test","project":null}
  ],
  "retirePrimary": false,
  "previousBinarySha256": "<previous executable digest>"
}
```

List every source project exactly once. Use exact local domains. The runner
normalizes IDNA, rejects duplicate normalized names and resolves slugs to
staged project identities. Include every existing assignment and explicitly
clear obsolete ones with `null`. An empty mapping list is valid if there are
no prior assignments. Retain `main` unless its separate retirement is approved.

```sh
iglo.email inbox migrate --dry-run --data-dir "$DATA" --backup "$WHOLE" --plan plan.json
```

The dry run writes no migration files. It reports aggregate counts and three
digests. Verify them and create a separate `prepare.json` with these fields.

```json
{
  "action":"prepare",
  "sourceSha256":"<sourceSha256>",
  "backupSha256":"<backupSha256>",
  "planSha256":"<planSha256>"
}
```

```sh
iglo.email inbox migrate --prepare --data-dir "$DATA" --backup "$WHOLE" --plan plan.json --approval prepare.json
```

Preparation locks the stopped store, restores the backup privately, verifies
parity and builds the sibling generation. It leaves service startup blocked.
Review the returned `stagedSha256` and `disclosure` before creating
`publish.json`. The `byProject` array gives distinct visible message counts
in the exact order of the plan's `projects` array, including a zero for any
retiring project. `ownerOnly` counts messages visible to no project. Each
message counts once. In the example below, main sees zero messages, sales
sees one, and five remain owner-only. Replace the example with the exact
reviewed totals. Publication checks them against the staged store and the
approved plan and generation digests.

The legacy diagnostic's `counts.unresolved` describes evidence before
assignment. For example, two verified signed domains may leave that diagnostic
unresolved while both map to sales in this plan. The message then counts
once for sales. Use the prepared disclosure for access review. Do not pipe
the output into an automatic approval.

```json
{
  "action":"publish",
  "sourceSha256":"<sourceSha256>",
  "backupSha256":"<backupSha256>",
  "planSha256":"<planSha256>",
  "stagedSha256":"<stagedSha256>",
  "disclosure":{"byProject":[0,1],"ownerOnly":5},
  "historicalDisclosureReviewed":true
}
```

Only when the plan explicitly retires primary `main` (`"retirePrimary": true`),
include this additional `retirement` field in the publication approval. First
verify the non-mail archive, review hostname and integration dependencies and
resolve project holds and active work. No assignment can target the retired
project.

With `"retirePrimary": false` (the default), `main` stays registered and served
live with all of its project-scoped non-mail assets intact (templates, project
settings, subscribers, lists, campaigns, sequences, non-mail send history,
uploads, webhooks, API credentials, public links and host routing), while its
mail moves into the shared instance Inbox with no special Inbox privileges. You
can still delete `main` separately after cutover from Projects, which archives
`projects/main/` into `backups/deleted/`.

With `"retirePrimary": true`, the live instance preserves the instance
administrator login (`/_/admin/instance/login`), all instance settings (SMTP,
SES, `inbox.*`, security), all migrated shared Inbox mail and every other
project. `main` itself is removed from the live project and hostname registry,
and `projects/main/` (its project-scoped templates, project settings,
subscribers, lists, campaigns, non-mail history and uploads) leaves live
service and is quarantined offline with verified parity under
`<dataDir>.inbox-generation.retirement/main` alongside the pre-migration whole
backup and `<dataDir>.inbox-generation`.

```json
{"retirement":{"action":"retire-primary-main","nonMailArchiveVerified":true,"externalDependenciesReviewed":true}}
```

```sh
iglo.email inbox migrate --publish --data-dir "$DATA" --backup "$WHOLE" --plan plan.json --approval publish.json
```

Publication verifies the staged store, makes and checks a new whole backup
in the private workspace and probes a disposable held copy with synthetic
principals. No server listens and no delivery loops start. It then exchanges
directories. The original remains in the sibling ending in
`.inbox-generation`. Keep the private journal and both generations intact.
Publication leaves the instance held. Existing project holds remain in force.

## Interruptions and rollback

On refusal the command exits nonzero without printing private inputs. Check
ownership, free space, shutdown, versions, backup integrity, approval digests
and retirement blockers. Fix the cause and repeat the same approved step with
identical inputs. Resume uses the private journal. An existing reserved
directory without a matching journal blocks the operation. Preserve it for
inspection. Do not edit a journal or bypass the lock. After an interrupted
publication, repeat publication before reopening. Startup can finish an
already approved exchange and immediately closes the rollback window.

Before **any** writer reopens the store, rollback is available with the
matching previous binary and a separate approval. Use the same four digests
from publication, set `action` to `rollback` and omit `disclosure` and all
review fields. If interrupted before or after directory exchange, repeat
the same rollback command with the same approval and previous executable.
The runner checks both fingerprints before completing the exchange.

```sh
iglo.email inbox migrate --rollback --data-dir "$DATA" --previous-binary "$OLD_BINARY" --approval rollback.json
```

After `rolledBack`, restore the matching executable in the service definition
and start that version only. The command never executes the supplied binary.
If keeping the new generation, first verify offline results and reconcile
delivery and consent records. Use the existing stopped-server
[hold release procedure](operations.md#restore) only after reconciliation.
Once a writer opens the generation, freeze and reconcile new mail, send
outcomes and every other delta before any recovery. Never replay sends or
swap directories manually.
