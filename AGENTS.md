# AGENTS.md

## Repository identity

The project is `iglo.email`; its canonical repository is https://github.com/iglo-tech/iglo.email and its default branch is `main`.

iglo.email is an independently maintained rewrite derived from listmonk v7.0.0-beta.1 (`6fcd95f`). It is not an upstream-parity fork and is not intended to operate as a public open-source community project. It is published "as is": no formal support process, no issue triage process, no release promise, and no community governance files.

License: AGPL-3.0, inherited from listmonk. Do not add code under incompatible licenses.

## Current state

The MVP work plan (M0 to M6) is complete and merged: subscribers, lists, campaigns, sending, sequences, transactional mail, webhooks, media, the admin UI, the public pages, the OpenAPI document and the local release (`bun run release:gate`, then `bun run release:publish`, D204). Remaining work is in the backlog in `docs/status.md`. Read `docs/design/README.md` first. When code and design disagree, fix one of them in the same change.

## Stack

- Bun ≥ 1.4, TypeScript, native ESM. Bun is the package manager (`bun.lock`).
- `Bun.serve` for HTTP. No Express or other framework.
- `bun:sqlite` as the only database. No Postgres, MySQL, Redis or external queue.
- Background work is rows in SQLite processed by in-process loops (`docs/design/02-architecture.md`). Do not add a job queue, workflow engine or Effect without updating `docs/design/09-decisions.md` first.
- Admin UI and public pages are server-rendered TSX with the in-house JSX runtime. Client-side interactivity uses Alpine.js and Oat, as in listmonk v7. No client framework there. The inbox (`web/inbox/`, `/_/inbox`) is the one exception: a React app bundled at build time (D208).
- Operator pages and assets live under `/_/*`. The exact path `/_` opens the dashboard. Operator page URLs are slashless and the server checks the session before serving the inbox or its bundles (D215). Keep API routes, webhooks and subscriber pages outside it. A completed instance administrator login on the primary origin issues both sessions, each with its own CSRF token (D214).
- User-authored email templates use Liquid (LiquidJS).
- One compiled executable per platform, Linux x86-64 and Linux arm64 only, plus one official multi-arch Docker image that only wraps that executable (D89). No macOS or other targets, no compose files and no other distribution paths. The dev-only upstream reference harness may run Postgres in a container.
- Feature complete but not wide (D89): one way to do each thing. Amazon SES is the only provider for sending, bounces and receiving, with receiving and 1:1 sending behind narrow interfaces (D208). Do not add a second way to do an existing job.

## Rules

- Before ruling out a Bun feature, check the installed command's help and the Bun documentation. Here `bun run check` runs the repository gate and `bun check --no-script` runs the built-in type checker.
- When asking the owner to decide, explain the issue, why it matters, the trade-offs and your recommendation in plain language. A request for clarification leaves the decision open. Attribute decisions to whoever made them.
- Use `@/` path-alias imports everywhere, including tests. No relative imports (`./`, `../`) unless a tool cannot resolve aliases.
- Keep module and function names close to listmonk's where that helps side-by-side review. Each ported file names its upstream source file in a header comment.
- Import from the module that owns a symbol. No barrel files, re-export layers, service locators or generic registries.
- No process-global state. Modules receive the database, settings and clock they use. Every loop takes an injected clock.
- A module owns its tables and SQL. Other modules call its functions instead of querying its tables.
- Network calls (SMTP, webhooks) never run inside a database transaction.
- listmonk's API is the starting point, not a constraint (D143). Ported endpoints begin with listmonk's paths, fields and results (D57), which is what an unchanged endpoint keeps. Change them whenever a feature, a simpler design or a better API needs it: listmonk compatibility never outweighs a simpler or better iglo.email. List each change in `docs/design/07-api-and-ui.md` with its reason and update the contract cases. A change needs a concrete benefit, not a matter of taste. Port implementation logic only where the result depends on it, and use native Bun/Web APIs elsewhere. Never relax formats, auth/permissions, atomicity or bounded-memory/security guarantees.
- Marketing sends are at-most-once. Never add an automatic retry that could send a marketing email twice.
- Add a runtime dependency only when the design lists it or a decision record justifies it.
- Do not restore upstream community files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue or PR templates, funding files).
- Dependency updates use Renovate. Do not add Dependabot.
- Dependency bumps must respect the 7-day release-age guard in Bun and Renovate. Only `@types/bun` and `bun-types`, which track the pinned Bun runtime, and the packages the owner publishes (`@igloczek/astro-bun-adapter`, `astro-electron`, `@iglo.tech/iglo.base`) are exempt. Keep the lists in `bunfig.toml` and `renovate.json` equal.
- A streamed answer that waits for its source (a child process, the network, a pause between pages) is a `StreamedResponse` (`src/server/response.ts`): with a plain `Response` the connection is cut after about 10 s of waiting.
- Application code logs only errors and things that need attention. No informational console output. CLI command output is fine.
- Whether an address may be added or sent to is decided by `src/validation/policy.ts` (D206): subscriber creation, import, the public form and every send path call the project's address policy. Do not add a second address check elsewhere.
- Shared Inbox project access is resolved only through `src/projects/domains.ts` (`normalizeLocalDomain`, `resolveDomain`) and durable per-message evidence (`src/inbox/scope.ts`, `docs/design/17-inbox-domains.md`): never infer project access from a mailbox, slug (`main`), HTTP host, or parsed headers, and never activate shared Inbox writes without the offline `iglo.email inbox migrate` cutover.
- Agents reach the shared Inbox only through the `OPERATIONS` allowlist in `src/inbox/agent.ts` (D221). A new Inbox route is closed to them until listed there; never list one that sends mail or leads to its permanent deletion.
- Formatting is `bun run format` (bun fmt). Do not run prettier on the repository: it formats differently and `format:check` fails.
- Write a project migration so it can run twice (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, upserts): upgrade tests rewind `user_version` and start again.
- Settings bind numbers as Go `int64`. A fractional setting needs `floatShape` in `src/settings/validate.ts`, and its stored value can read back as a raw JSON number (`floatValue`).
- A purge that the retention loop calls (`Purge`) runs inside the loop's write transaction; it must not open its own.

## Production builds

Use Bun 1.5.0 as the build driver. `bun run build` embeds the assets and runs `scripts/aot.ts` on Linux x64 or arm64. Keep the release compiler separately pinned. The script downloads the target compiler from npm on first use, checks its SHA-256 on every build and runs `bun build --compile --aot`. The cache is under `$XDG_CACHE_HOME/iglo.email` (default `~/.cache/iglo.email`). Keep the exact package version, both hashes and reported revision together. On upgrades check `--revision`, `build --help`, the license and source pins in `scripts/release.ts`, and the compiled release and template tests.

AOT requires the target CPU architecture. On the x64 release host run `bun scripts/aot.ts arm64` after the native build. Docker with arm64 binfmt/QEMU runs the arm64 compiler and writes `dist/iglo.email-arm64`. `release:publish` uses this path and runs the arm64 image before it tags (D223). The final image copies each packaged executable unchanged. Test fixtures can still use ordinary compilation. See [measurements](docs/perf/aot.md).

## Tests

- Tests verify observable behavior through public boundaries: HTTP API, rendered pages, emails received by the SMTP sink (Mailpit), and webhook deliveries received by a test server. Never read source files as text or assert on implementation details.
- Upstream listmonk v7.0.0-beta.1 is the reference for ported behavior, not an authority over it (D143): the API contract suite runs against both, and a deliberate difference is marked there. Read upstream source from a local checkout at the pinned commit, never from memory. Write the contract tests for an endpoint first and run them against upstream, then port the code.
- Time-dependent behavior is tested by advancing the injected clock, not by sleeping.
- SES/SNS behavior is tested by posting signed fixture notifications to the instance's route: `test/deliverability/fixture.ts` starts an in-process instance with a `TestClock`, a fake SNS fetch and two projects.
- Use `agent-browser` to verify the admin UI and public pages.
- Store manual test data and test credentials in regular `.md` files in the repository.
- A new instance migration moves the instance schema version pinned in `test/backup/instance-database.test.ts`. A new instance settings key needs a non-default value in `test/settings/native-keys.test.ts`, and the "earlier release" in `test/settings/private-target-upgrade.test.ts` must not seed it. Tests that rewind `user_version` run a migration again, so instance migrations use `IF NOT EXISTS`.
- Never commit production data, backups, real credentials or anything taken from them. Tests never use real SMTP servers or real webhook endpoints.

## Work split

The port is split into tasks in `docs/design/11-work-plan.md`. A task's worker follows its brief and the worker rules there, and changes only the modules the task owns. The chief of staff follows `docs/chief-of-staff.md` and keeps `docs/status.md` current. Agents decide and merge without the owner; decisions are logged for later review.

## Verification

The lead only plans and checks, writing no code. One fresh independent reviewer joins the lead per round for PRs and audits (D203). During a task, roles run only the tests and checks the change can affect; the full acceptance runs once on the approved head before the merge, and the release commit runs the whole gate (D145). GitHub Actions runs nothing: there is no workflow, every test runs on this host, and so does the release (D204). See `docs/chief-of-staff.md`.

`scripts/verify` is the canonical local verification entrypoint (D205):

```sh
scripts/verify            # the whole repository gate: `bun run check` (format, lint, types, every test, build)
scripts/verify --changed  # fast iteration: format, lint, types, then only the tests `bun test --changed=origin/main` finds affected
```

Both unset `DISPLAY` and set `BROWSER=true`, so nothing opens a window. `--changed=<ref>` compares against another ref. Use `--changed` while iterating and the full form before asking for review and for the acceptance run. `--changed` follows imports only, so it does not select tests that drive the compiled executable (backup, bootstrap, release and the like): name those yourself. It compares with the local ref, so `git fetch` first.

The test suite runs only on Linux: the build lock in `test/production-build.ts` loads `libc.so.6`, so on macOS every test run fails before the first test. Format, lint and typecheck work on macOS; run the tests on a Linux host.

The individual local checks are:

```sh
bun install --frozen-lockfile
bun run assets:build
bun run test test/jsx test/ui
bun run ui:verify
bun run format:check
bun run lint
bun run typecheck
bun run check
bun run test test/server
bun run test test/contract
bun run contract:normal
bun run contract:fixture
bun run contract:roles
bun run contract:roles:reference
```

`bun install` prepares the generated browser bundles and asset manifest; `bun run assets:build` reproduces them. `bun run ui:verify` checks the compiled test-only shell and production public page without Docker. `bun run check` includes formatting, lint, types, behavior tests (`bun run test`) and the compiled build, so do not run `bun test` or `bun run build` separately as well: that repeats the whole suite. `bun run test` (`scripts/test.ts`) checks the build once, then runs the test files in parallel worker processes, two thirds of the CPU threads rounded up (2 to 16, 8 on a 12-thread host; `IGLO_TEST_PARALLEL=<n>` overrides; each file in its own global) with a per-test timeout of ten minutes, ordered by `test/timings.json`, with `TMPDIR` in a per-run directory on `/dev/shm` (Linux, at least 4 GiB free; removed when the run ends; `IGLO_TEST_TMPDIR=system` keeps the caller's `TMPDIR`). Extra arguments go to `bun test`. The per-test timeout is only the last resort: a test sets none of its own, and what it waits for goes through `test/wait.ts` or `test/progress.ts`, which end a hang or a spin by idle and CPU time, so a busy host only makes a test slower. For several paths use `bun run test <paths>`, or give `bun test` a `--timeout`: a bare serial `bun test` applies the preload's limit to its first file only and Bun's 5 s to the others. `--timeout` reaches those others; in the first file the preload's limit wins. The preload sets `IGLO_TEST_FAST_PASSWORD_HASH=1`, so in-process code hashes passwords with Argon2id m=1024,t=1; the compiled executable ignores the flag and always uses the production parameters (D205, `test/users/password-cost.test.ts`). A test about password hashing cost must therefore drive the compiled executable. Any other `bun test` run (a file, a directory, or a bare `bun test --parallel=<n> <dirs>`) checks the build before its first test file through the preload in `bunfig.toml` (`test/preload.ts`, `test/production-build.ts`; test discovery there is limited to `test/`), so it needs no prior build or `bun run assets:build`. Both build only when the inputs' content hash changed, into a staging copy whose files are renamed into place, so runs sharing a checkout do not disturb each other (D168). New tests must not use fixed ports, shared paths outside a temporary directory, or `bun run build`; call `ensureProductionBuild()`. Refresh the timings with `bun run test --update-timings`. The suite's wall time is bounded by its longest file (D205): split a file whose cases are independent rather than letting it grow past about a minute under full load. Measurements are in `docs/perf/test-speed.md`. `bun run hooks:install` enables the repository-local hooks: the pre-commit formatting check and the pre-push check that refuses a `v*` tag without a passing release gate record for its tree (D204). The bootstrap tests exercise the compiled executable from a temporary directory. `bun run test test/server` exercises the shared HTTP contracts, including embedded translations. `bun run contract:normal` tests the compiled production core and real protected health with a generated API credential; `bun run contract:auth` runs the shared stateful user/auth corpus against compiled production. `bun run contract:lists` runs the shared list corpus and restart check against compiled production; `bun run contract:lists:reference` runs it against pinned upstream. `bun run contract:fixture` retains the separately labelled synthetic gate, shared helpers and normalization probes. `bun run contract:reference` and its `bun run server:reference` compatibility alias use the M0.2 runner and pinned upstream; they require Docker and downloads. The commands, coverage and smoke checks are documented in `test/reference/README.md`. List owners promote the remaining helper cases as their endpoints are ported.

`bun run e2e` runs the adapted Playwright specs against the compiled executable, spread over `E2E_WORKERS` independent stacks (default 2; one spec file at a time per stack, `E2E_WORKERS=1` for one stack), and `bun run e2e:browser` makes one `agent-browser` pass over the same screens; see `test/e2e/README.md`. Neither is part of `bun run check`. The release gate runs `E2E_WORKERS=10 bun run e2e` (its `e2e` step) before any tag (D96, D204); it is not a merge gate for PRs.

`bun run release:gate` runs the whole release gate on this host against exports of one commit, side by side and every test once, in about ten minutes (`docs/briefs/B100.md`, D223) (`--dry-run` lists the steps, `--resume` runs what has not passed yet, `--only <steps>` runs some and writes no record). When every step has passed it writes a record for the commit's tree under `$(git rev-parse --git-common-dir)/iglo-release/`; `.githooks/pre-push` and `bun run release:publish` require it. `bun run release:publish --notes <file>` builds both executables, tags and pushes `v<version>`, creates the draft GitHub release and pushes the multi-arch GHCR image `:<version>`; `--publish` publishes the draft once it is verified and only then moves `:latest` to that image (D204). The gate refuses to run unless its own files match the gated commit's, and `release:publish` refuses unless the record's Bun is the running Bun and HEAD is on `main`, and by default checks the gh and GHCR credentials before it pushes the tag. When GHCR writes belong on another host, add `--archive` to both publisher commands and follow [D212](docs/design/09-decisions.md#d212-delegate-registry-writes-with-an-oci-archive-2026-12-24). `test/release/gate-coverage.test.ts` fails when a `package.json` script is neither a gate step nor excluded with a reason.

`bun run test test/db test/loops` covers the database and loop contracts with synthetic fixture-owned stores. `bun run db:measure` repeats the bounded native-versus-helper storage workload; `bun run auth:measure` repeats the opt-in auth measurements. Neither is a gate threshold.

Changes to sending, scheduling or storage must include before/after measurements, stored under `docs/perf/`.

Place archived control source beneath an owned test-excluded cache such as
`node_modules/.cache/`, not an ordinary git-ignored source directory: Bun's
test discovery can still traverse the latter and run the control's tests too.
Preserve source/executable hashes and use an archive, not another worktree.

The development reference requires Git, Docker and access to the pinned GitHub releases and Postgres image. Run `bun run reference:prepare`, `bun run reference:smoke`, or `bun run reference:run -- <command> [args...]`. These are separate from `bun run check`.
