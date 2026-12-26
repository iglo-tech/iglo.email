# Development reference and test services

This harness is for development and contract tests. It is not included in the
iglo.email executable. It requires Bun 1.4+, Git, network access to GitHub and
its release assets, and, for the runner/smoke, the Docker CLI and a running
Docker daemon with access to the `postgres:17-alpine` image. No Go toolchain,
Mailpit container, fixed host port, or application container is needed.

```sh
bun install --frozen-lockfile
bun run reference:prepare
bun run reference:smoke
bun run contract:reference
bun run reference:run -- bun -e 'if (!process.env.REFERENCE_URL) process.exit(1)'
bun run check
```

`reference:prepare` fetches listmonk source at
`6fcd95f32bb633d3a62a06c383c0b3322eecc898` and the native published listmonk
`v7.0.0-beta.1` and Mailpit `v1.32.0` archives. Each archive's pinned SHA-256 is
checked before extracting its executable; cached archives, executables, and the
source checkout are checked on every invocation. A wrong or modified cache fails
without overwriting it. To repair one, inspect and remove only the offending
entry in the cache directory, then prepare again.

The cache is one per-user directory outside the checkout, shared by every
worktree: `$IGLO_REFERENCE_CACHE` if set (an absolute path), otherwise
`$XDG_CACHE_HOME/iglo.email/reference`, otherwise
`~/.cache/iglo.email/reference`. The source checkout is
`listmonk-source-<commit>`; the archives and executables are named by version
and platform. Each entry is created under a temporary name and renamed into
place, so worktrees preparing at the same time share it safely. Keeping it out
of the checkout means a worktree never contains a nested Git repository (which
worktree cleanup would refuse to remove) and does not download about 70 MB
again. Bun's test discovery never sees the upstream Playwright specs.
Per-checkout run state (run directories, kept failure logs and smoke scratch
files) stays in the ignored `upstream/reference/` directory.
Under D47, preparation also checksum-caches Go 1.27.2's `lib/time/zoneinfo.zip`
(IANA 2026c, SHA-256
`b2d18a7c8fa8142097a48c99609fb3c92db5ee98bc740294e57eab8ae9f94779`).
The runner passes its absolute path as `ZONEINFO` to the unchanged listmonk
process. Named-zone comparisons use the same pinned identifiers as native
validation, including `US/Eastern`, rather than depending on which aliases
the host installed. Go retains its system fallback for names absent from the
archive; this does not establish parity for arbitrary host extensions.
Linux x86-64 and Linux arm64 are the only targets (D89). The Linux Docker lifecycle is exercised
locally and in CI on x86-64; the harness also selects the arm64 listmonk binary, and its arm64
lifecycle verification is not part of the release workflow.

`reference:run` prepares as needed, creates one labelled Postgres container and
volume, and launches native listmonk, Mailpit, and a loopback webhook receiver.
It waits for readiness, runs the exact command and argument vector supplied
without shell interpolation, then stops its processes and removes its own
container, volume, and run directory even on errors, SIGTERM, or SIGINT. The
command's exit status is returned. Each invocation has an independent random
run ID and ports. The Postgres container has a 256 MiB memory limit and one CPU.
Readiness requires the container's `pg_isready` to accept connections over
`127.0.0.1:5432` and the published loopback port to complete a protocol handshake.
The explicit TCP probe excludes the image's temporary Unix-socket initialization
server; SSL negotiation alone can succeed while database startup is still rejected.
The existing bounded readiness loop waits before installation; the installer is
run once, with no automatic install retry.
The test command has a ten-minute deadline; set `REFERENCE_COMMAND_TIMEOUT_MS`
to an integer from 1000 to 3600000 to choose a different deadline. A timeout
stops the command's process group and exits 124.
When a child exits, its remaining descendants are stopped immediately and its
process-group identity is retired. Later cleanup and timeout callbacks do not
send signals using that exited child's saved group ID.
The Docker daemon and image cache are not changed beyond ordinary image pulls;
verified downloads remain cached. Services do not inherit `LISTMONK_*`,
Mailpit relay/forwarding, or `POSTGRES_*` settings from the caller. All service
ports bind to loopback. The initial listmonk server starts in passive mode to
configure local SMTP and disable update checks through its settings API, then
restarts normally before the command is run.

The child inherits its caller's environment and receives these additional values:

| Variable | Meaning |
|---|---|
| `REFERENCE_URL` | listmonk HTTP origin |
| `REFERENCE_API_USER`, `REFERENCE_API_TOKEN` | synthetic API username and per-run generated API token; Basic and token authentication are exercised |
| `MAILPIT_URL` | Mailpit HTTP origin, including `/api/v1/messages` |
| `MAILPIT_SMTP_HOST`, `MAILPIT_SMTP_PORT` | loopback SMTP listener |
| `WEBHOOK_URL` | webhook delivery endpoint (`POST /deliver`) |
| `WEBHOOK_RECEIVER_URL` | receiver HTTP origin for capture and controls |
| `REFERENCE_RUN_ID` | unique ID used to label owned Docker resources |
| `REFERENCE_DB_CONTAINER`, `REFERENCE_DB_USER`, `REFERENCE_DB_NAME` | this run's Postgres container and its database user and name; `upstreamSetting()` in `upstream-db.ts` reads a stored setting with `docker exec psql` over the local socket (no password is passed) |

When a reference run fails, its `listmonk.log` is copied to
`upstream/reference/failed-logs/<run-id>-listmonk.log` before the run directory
is removed, and the harness prints that path. Passing runs keep nothing.

The token is captured privately from the installer, and the harness does not
print it. The child command is responsible for not printing it. See
[fixtures.md](fixtures.md) for the synthetic admin, database, and mail data.
Fresh listmonk installation also adds its own sample data.

## HTTP contract corpus

The shared, explicit case definitions are in `test/contract/cases.ts`; the
reference-first protected-read observations and synthetic fixture credentials
are in [`test/contract/fixtures.md`](../contract/fixtures.md). Its M0.5 coverage
table is historical; the current public-page coverage is described below.

```sh
bun run test test/contract
bun run test test/users
bun run contract:normal
bun run contract:auth
bun run contract:roles
bun run contract:roles:reference
bun run contract:lists
bun run contract:lists:reference
bun run reference:run -- bun test/contract/auth.ts reference
bun run contract:fixture
bun run contract:reference
bun run server:reference
```

`contract:reference` launches this runner once under `reference:run` and checks
the pinned upstream. `server:reference` is the compatibility alias, not a second
corpus or nested service stack. Ordinary tests and the normal/fixture commands
need no Docker or reference downloads.

The normal production profile builds and starts the compiled executable from an
unrelated temporary working directory, with an empty PATH and fresh data dir.
It bootstraps the synthetic human, logs in through the real form, and creates a
real API user through the protected user API. The generated credential remains
in memory and authenticates the promoted Basic, token and invalid-token health
cases against actual production. `contract:auth` uses the same provisioning and
the stateful `test/contract/auth.ts` corpus; the explicit `reference:run`
command above runs that corpus against pinned upstream with invocation-owned
users and role fixtures. The final sole-admin probe restores the invocation-owned
bootstrap user in a finally block; it is not for a persistent or real server.
Its D26-D29 differences are
documented in `test/contract/fixtures.md`. No generated secret is reported.

`contract:roles` runs the shared role and factor corpus against compiled production;
`contract:roles:reference` runs that same corpus against the disposable pinned
upstream. The compiled command also restarts a real server on the same disposable
data directory and checks persisted sessions and factors, rejected old challenges,
and the embedded QR/runtime dependency notices over HTTP with a detached working
directory. The list-child fixture provisions synthetic lists only in a labelled
loopback test boundary; it is not a production list API.

The separate fixture profile retains its synthetic auth gate and representative
list/helper routes; generated ID/timestamp probes verify normalization only.
The labelled `test/users` fixture composes production owners with fake-clock,
peer and synthetic list controls for cases that cannot yet be provisioned through
production list APIs. These fixtures are not evidence of production subscriber or campaign endpoints. The shared M1.5 list corpus runs against pinned upstream and the compiled production process, with real generated API credentials. Positive membership counts are also checked through the production subscriber API; campaign snapshots remain separately labelled synthetic fixture evidence. Domain owners promote helper cases as their routes land.
Public HTML 404 semantics and embedded static responses are covered in both
upstream and compiled production, with explicit per-target site names and
attribution. Repeat the reference-first observations with
`bun run reference:run -- bun test/ui/reference-observe.ts`. Static HEAD requests
on the pinned upstream return 405 with no content type. The normal implementation
supports metadata-only HEAD under D21 and advertises `OPTIONS, GET, HEAD` on
OPTIONS/405, versus upstream's `OPTIONS, GET`. Declared Allow headers are checked
by the corpus. Encoded static dot segments have an explicit D18 case against
real compiled production as well as upstream; both refuse the resource with
their documented plain-text versus HTML 404 bodies.

For an already running owned loopback target, the CLI also accepts an explicit
base URL and profile. For example, inside a `reference:run` child:

```sh
bun test/contract/cli.ts run --mode reference --target upstream --profile all
```

The reference URL and synthetic credentials come from `REFERENCE_URL`,
`REFERENCE_API_USER` and `REFERENCE_API_TOKEN`; `--base-url` can override the
origin. Normal direct runs specify the production/core or fixture/staged mode,
target and profile, plus `--base-url`. Set both
`CONTRACT_API_USER` and `CONTRACT_API_TOKEN` for authenticated fixture cases.
Only numeric HTTP loopback origins with an explicit port are accepted. `--case`
selects a known supported case; requesting an unported production case fails
before an HTTP request. Credentials must never appear in a URL or command line.

## Template corpus (M1.8 in progress)

`bun run contract:templates:reference` runs the source-first template cases
against the pinned upstream; `bun run contract:templates` runs the same shared
corpus against the compiled production task branch. Liquid and Go samples are
separate, and the D54 differences are labelled in the cases. The test-only
`bun test/templates/compiled-check.ts` builds the production renderer into an
isolated Linux bubblewrap fixture with a local canary and network trap. These
are initial gates, not evidence that the full M1.8 security and performance
acceptance has passed.

Coverage map (finite cases, not universal parser spellings or interleavings):

| Boundary | Evidence |
|---|---|
| Source-first CRUD, projections, defaults, search and preview | shared `test/contract/templates.ts`, paired upstream and compiled profiles with named D54 differences |
| References, high IDs, reinitialization and diagnostics | `test/templates/store.test.ts` test-only campaign owner and production template routes |
| Authority and concurrency | template auth contract and held-body role/user/session tests; omitted-field updates, default/delete race, held-render revocation and real four-admission HTTP 429/recovery |
| Data and rendering | `test/templates/render.test.ts` covers serialized input boundaries, object rejection without traps, Liquid subset, budgets, escaped/raw composition, clock/translation isolation, built-ins and Markdown reference expansion |
| Compiled renderer and capability traps | `test/templates/compiled-fixture.ts` exercises the same production renderer, data admission, Markdown and file/loopback traps under `compiled-check.ts` |
| Browser and SMTP | authenticated stored/posted preview browser check and protected SMTP diagnostic corpus; actual hosted isolation remains a CI result |

The isolated fixture uses bubblewrap on Linux and is never silently skipped.
The two disposable GitHub Ubuntu runners explicitly disable their AppArmor
unprivileged-user-namespace restriction and probe bubblewrap before the gate.
That runner-only setup does not change application behavior or establish local
isolation on hosts with different namespace policy.

## Webhook receiver

- `POST $WEBHOOK_URL` captures request headers and the original body and returns
  the selected status (200 by default).
- `GET $WEBHOOK_RECEIVER_URL/deliveries` returns an array of objects containing
  `method`, lowercase `headers`, `body` decoded as UTF-8, and `bodyBase64`, which
  preserves the exact bytes for non-UTF-8 bodies.
- `DELETE $WEBHOOK_RECEIVER_URL/deliveries` clears captures and returns 204.
- `PUT $WEBHOOK_RECEIVER_URL/status` with JSON `{"status": 503}` changes the
  delivery response; accepted statuses are integers from 200 to 599.

This receiver only records requests and chooses a response; testing delivery
retries is a later task. Its state is private to one runner instance.

`reference:smoke` invokes the public runner and checks the pinned source and
binary versions, health and authenticated settings, an upstream transactional
email received in Mailpit, webhook bytes/headers/reset/status, argument
preservation, concurrent isolation, command failure and deadline, partial
startup failure, termination during startup, both termination signals, and
cleanup of a signal-resistant child and grandchild, including a parent that exits
before its descendant. It creates an unrelated sentinel process
and Docker volume and checks that they survive. These integration checks are
explicit: `bun test` and `bun run check` do not need Docker or downloads.

The shared static corpus also covers equivalent escaped stylesheet filenames
and redundant separators. The source-first observation checks the escaped Geist
font name; compiled-production HTTP tests verify its MIME type and WOFF2 bytes.
The application decodes names once and cleans separators within the original
embedded namespace, without arbitrary filesystem lookup.

M1.4 D32 cases distinguish required top-level user-role permission replacement (omitted/null: reference 500, normal safe 400, unchanged stored role) from compatible omitted/null/[] list-child clearing. The common role corpus runs these in both modes; the labelled synthetic-list HTTP fixture additionally proves removal of an existing grant and its effective access.


The D35 list corpus additionally exercises ordered Go JSON field aliases and
slice replacement, XML local field names and repeated elements, predefined and
numeric entities, CDATA, and the explicitly bounded XML declaration/depth/body
cases. It records upstream POST 500/22001 and PUT truncation against the normal
safe 400/no-write tag boundary. Compiled `contract:lists` also checks the XML
parser's complete locked notice closure through HTTP after starting from a
detached working directory. These cases do not assert complete XML parity.

D36 covers ignored response-only metadata independently of writable fields,
including create/update outcomes, generated identity/timestamp/count protection
and GET snapshots. D37 corrects malformed consumed XML (ignored attributes,
comments and text included), invalid consumed UTF-8 and first-root suffix
handling. The paired corpus uses bytes for invalid-encoding cases and preserves
JSON replacement decoding. Complete first roots followed by incomplete or
invalid-byte unused suffixes remain accepted; body-size limits still apply to
the whole request.

The current parser is saxes 6.0.0 (ISC) with xmlchars 2.2.0 (MIT), replacing
fast-xml-parser and its closure. The published saxes directory omits LICENSE;
the complete source notice from registry gitHead
211fa0ebec9b628affc09219199639887174bfc3 is bundled as a version-specific
override. A committed Bun patch corrects only its TypeScript 6 declaration
constraints and optional-property types; runtime JavaScript is unchanged and
strict checking remains enabled. Frozen installs reproduce that patch.

The event parser supplies XML syntax, character/reference and comment handling.
The application counts depth on opening events, rejects DTD (no registration,
expansion or external resolver), maps direct writable text/CDATA and stops after
the first complete root. Fatal UTF-8 decoding at ASCII > boundaries ensures
invalid consumed bytes fail without decoding the unused suffix. Compiled
HTTP restart acceptance serves both current notices and confirms the old
parser/override notice paths are absent. No complete XML/Go parity or parser
maintenance guarantee is claimed; the dependency is pinned and upstream archived.

## M1.6 subscriber contracts

`bun run contract:subscribers:reference` runs the invocation-owned subscriber
CRUD/membership and scoped authorization observations against pinned upstream.
`bun run contract:subscribers` runs the paired compiled-production corpus, D38/D39
external selectors, live scope and restart cases, and real positive list counts.
`bun test/subscribers/dot-path-observe.ts` records D18 dot-segment normalization with raw loopback HTTP;
see [subscriber fixtures](../subscribers/fixtures.md). External-ID cases are
normal-only and are never attributed to upstream. D40 explicitly records the
reference's int32 query-width errors and the native signed-64-bit outcomes.

M1.6's shared subscriber binding regressions run against both compiled
production and the pinned reference. They exercise ordered duplicate members,
UTF-8/Unicode and numeric attribute boundaries, email normalization, bounded
forms and XML scalars through HTTP. D38 cases label the reference's validation
of fields that the relevant normal operation discards. The normal subscriber
extension also checks the embedded Go standard-library notice.

### M1.2 settings

`bun run contract:settings:reference` runs the shared settings corpus against
a disposable pinned instance. `bun run contract:settings` runs that corpus
against compiled production, plus restart, domain policy, authorization, CSRF,
origin, and in-flight checks. D44's unknown and malformed per-key writes are
paired explicitly. Session-duration writes update the policy for newly created
sessions under D45; each issued session retains its saved expiry, and legacy
sessions retain their creation time plus seven days. Expired sessions cannot be
revived by increasing the policy. Injected-clock expiry and legacy cases reopen
fixture owners and their database; a separate compiled test exercises an actual
process restart with a retained valid session. D46 covers final writable NUL
rejection with safe native 400/no write versus reference 500/no write. The corpus
is representative rather than an exhaustive proof of parser compatibility.
The M2.1 candidate adds `bun run contract:messaging:reference` for the pinned
SMTP-test response and Mailpit message, and `bun run contract:messaging` for
compiled production, D49 admission and D50 settings. A test-only caller runs in Bun and as a compiled executable, reads the real
settings owner and checks authentication and RSA signatures before and after
restart/retention and null clearing. `bun run messaging:fixture`
checks production message composition through owned Mailpit; `messaging:faults`,
`messaging:auth` and `messaging:tls` exercise the owned relay and local TLS
Mailpit. `bun run messaging:corpus` drives plain, Unicode HTML/alternate,
binary and inline attachments, and server/message headers through the pinned
TX/template API first and then a separately compiled production-owner caller.
The reference harness creates its invocation-owned filesystem upload directory
and opts into synthetic SMTP headers for this corpus only. SMTP tests also cover
body-held revocation, CSRF, origin, API credentials, capacity and absolute
deadlines. A compiled process is stopped while a test response is held after
Mailpit accepts DATA. TLS probes include process-local CA trust and hostname
mismatch in STARTTLS and implicit modes. These are finite fixture observations,
not provider or final-delivery evidence; the TX endpoint itself is not ported.

The D51 regression corpus pairs missing AUTH for configured PLAIN/LOGIN/CRAM
(500 and no message in either mode) and partial Cc/Bcc rejection (native safe
partial-acceptance 500 with one intake, pinned 500 with no DATA/intake). The
owner's partial accepted/rejected result never authorizes replay. Native also
rejects an unadvertised selected mechanism without transmitting credentials;
the paired AUTH relay verifies native500/no AUTH/no intake versus reference
200/authentication/one intake when it would accept that unadvertised method.

`bun run messaging:routing` pairs exact/domain selection for ordinary,
quoted-local and Unicode From spellings through the pinned TX driver and a
compiled owner caller. The shared HTTP corpus covers PLAIN refusal on an
unencrypted non-localhost-named owned peer, recipient-list rejection and a
quoted-display-name positive control. Null header maps are exercised through
both the HTTP diagnostic and persisted settings/restart/signing callers. The
trusted TLS clients authenticate with PLAIN after STARTTLS/implicit TLS.

D52 adds the explicit quoted-local @ case: the pinned first-separator bucket
and native actual-domain bucket each receive one message with a valid envelope
Return-Path. Other routing controls still agree. The shared SMTP corpus also
checks password-first LOGIN challenges and unknown-challenge rejection without
a credential reply; the relay distinguishes AUTH cancellation from credentials.

## M2.2 native send evidence

`bun run contract:sends` checks the empty journal in compiled production and
runs the separately labelled owner fixture for projection, enqueue bounds,
resend lineage, TCP refusal/backoff, wake and subscriber admission. It is not
an upstream parity corpus. `bun run sends:crash` compiles a test-only producer,
then uses the invocation-owned Mailpit and loopback relays for SIGKILL barriers
before claim, after claim, during DATA, after sink acceptance before final ACK,
after ACK before journal commit, and after journal commit. Its injected marketing
policy exercises mechanics only; production marketing remains unavailable until
M2.4. `bun run sends:proofs` exercises explicit temporary/permanent AUTH and
all-recipient RCPT responses plus partial acceptance through the same compiled
fixture and its invocation-owned relay. These finite cases do not establish
final delivery or exactly-once sending.
Manual resend of unknown can duplicate a prior uncertain delivery.

The expanded `sends:proofs` gate also kills and restarts the injected-clock
producer between each retry, checks mixed 4xx/5xx recipient refusal, DATA and
final-ACK losses, fixture-authorized marketing refusal, and held authority
revocations followed by a positive SMTP control delivery. The six crash
barriers additionally cover both transactional and fixture-authorized marketing
mechanics where material. No fixture policy grants production marketing.
`bun run sends:production` seeds disposable databases with the test-only owner,
then runs the real compiled server with persisted SMTP settings. It covers
queued and interrupted recovery, terminal restart, immutable binary and large
payload delivery, an idle stop, a held SMTP socket and queued remainder during
shutdown, and isolation between two actual instances. The fixture controls and
historical arrangements are never in the production executable. Mailpit and
relays are invocation-owned; outcomes establish SMTP intake, not final delivery.

| D53 boundary | Observable evidence |
|---|---|
| Prepared bytes, limits, identities and safe reads | `test/sends/journal.test.ts`; `sends:production` Mailpit byte and Message-ID cases |
| Claims, recovery and no replay | `sends:crash` compiled fixture barriers; `sends:production` actual executable reopen |
| SMTP proof and retry persistence | `sends:proofs` owned relays and injected-clock process kills; existing M2.1 SMTP gates |
| Resend, authorization and live eligibility | Native journal HTTP tests; `sends:proofs` held revocations with control intake |
| Shutdown and isolation | `sends:production`, plus M2.1 messaging deadline gates |
| Forward migration and common behavior | `test/sends/migration.ts`, compiled contract profiles, pinned upstream corpora |

The bounded SMTP outcomes are not an exhaustive equivalence or interleaving
proof. Production still has no enqueue endpoint and no marketing policy.

M1.8 round1 regressions share finite loop-helper and filter-argument inputs
between `budget-regressions.test.ts`, the isolated compiled renderer and the
actual compiled production preview corpus. Long loop records and both invalid
large arity and valid-arity cumulative argument work are rejected; reviewed
loop metadata and ordinary filters remain positive controls. This includes
implicit loop-record conversion as well as direct helper property access.


M1.8 round2 adds `for` named/flag and valid cumulative modifier-work cases to
those three boundaries, with ordinary offset/limit/reversed/continue controls.
Unknown names reject before runtime hash allocation/evaluation; accepted
arguments reserve work and array/object counts reject before implicit coercion.
A bounded large-context coercion regression also runs through source HTTP and
the isolated compiled renderer (production previews supply synthetic context).

M2.3 adds `bun run contract:tx:reference` (pinned upstream `POST /api/tx`
results observed in Mailpit) and `bun run contract:tx`, which runs the same
corpus against compiled production with its declared differences, async,
idempotency (including across restart), D58 marketing staging and atomicity.
In-process behavior, limits and authorization are in `bun run test test/tx`;
`bun run tx:measure` records docs/perf/M2.3-tx.md.
