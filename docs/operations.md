# Operations guide

How to run iglo.email in production. The commands here were run on 2026-10-31 on Debian 13, with
a build of this branch, synthetic data and paths under a temporary directory in place of
`/usr/local/bin`, `/var/lib` and `/var/backups`. What was not run is listed under
[Unverified](#unverified). The account, ownership and restore commands ran as written, as root in a
throwaway user and mount namespace, so `/etc`, `/var/lib` and `/var/backups` there were temporary
copies.

One server is an **instance**: one process, one data directory, one SMTP (Amazon SES)
configuration, one admin account and one send queue. It serves zero or more **projects**, each an
audience with its own database, users, API tokens and hostname ([14-projects](design/14-projects.md),
D142). A fresh instance has no projects. Sign in at `/_/admin/instance/login` and create the first
project on the Projects page. Where this guide says "the server", it means the
instance; [Projects](#projects) covers adding more.

## Install

Each release on [GitHub](https://github.com/iglo-tech/iglo.email/releases) has one executable per
architecture, `iglo.email-linux-x64` and `iglo.email-linux-arm64`, plus `SHA256SUMS`, `LICENSE` and
`THIRD-PARTY-NOTICES.txt`. Releases are tested, built and published from the maintainers' own
x86-64 host (`bun run release:gate`, then `bun run release:publish`); no hosted CI builds them.
Linux on x86-64 (an SSE4.2 CPU, Nehalem or newer)
and on arm64 are the only supported platforms; there are no macOS or Windows builds. The server
needs glibc, and neither Bun nor a checkout. Download the files of the version you want into an
empty directory, then pick your architecture (`uname -m` prints `x86_64` or `aarch64`):

```sh
sha256sum --check --strict --ignore-missing SHA256SUMS
install -m 0755 iglo.email-linux-x64 /usr/local/bin/iglo.email    # or iglo.email-linux-arm64
iglo.email --version
```

To build for the local architecture on Linux, use Bun 1.4.5. The first build downloads a pinned
AOT compiler from npm and checks its SHA-256. For an arm64 build on x86-64, run
`bun scripts/aot.ts arm64` after `bun run build` with Docker and arm64 binfmt/QEMU installed.
That writes `dist/iglo.email-arm64`. For a native build run the following commands.

```sh
bun install --frozen-lockfile
bun run build
install -m 0755 dist/iglo.email /usr/local/bin/iglo.email
```

Create the service account, and the data and backup directories it owns, closed to everyone else.
Run this as root:

```sh
groupadd --system iglo-email
useradd --system --gid iglo-email --home-dir /var/lib/iglo.email --shell /usr/sbin/nologin iglo-email
install -d -o iglo-email -g iglo-email -m 0700 /var/lib/iglo.email /var/backups/iglo.email
install -d -o root -g iglo-email -m 0750 /etc/iglo.email
```

Run every `iglo.email` command below as that account, so what it creates keeps that owner:

```sh
runuser -u iglo-email -- iglo.email backup --help
```

The first start creates the admin account from `IGLO_EMAIL_ADMIN_USER` and
`IGLO_EMAIL_ADMIN_PASSWORD`. They are read only while the instance has no admin account, and there
is no public first-account form. Without them `/health` works and login is denied.

**One admin account (B140).** The account lives in `instance.db` and every project holds a copy of
it: a Super Admin user with the same name, password and TOTP. Log in on any project's
`/_/admin/login` with it, or on the instance host's `/_/admin/instance/login`, which leads to the
Projects page ([Projects](#projects)); `/_/admin/instance/account` changes the password and TOTP for
every project at once, and `/_/admin/instance/open/<slug>` opens a project without a second sign-in. A password or TOTP change made anywhere (a
project's profile or 2FA, the reset mail, the Account page, the CLI) reaches the instance and every
project, and ends the admin's other sessions. A project's Users page cannot delete, disable, rename
or re-role the copy (`403`), and no other project user may take its name (`409`). The instance
sessions are the `instance_session` and `instance_csrf` cookies, beside a project's `session` and
`csrf` on the instance host.

Open `/_` on a project host for its dashboard. Without a primary project, the instance host takes you to Projects. Bookmarks ending in a slash redirect to the same page without it.
Login keeps the destination and its query. A valid session skips the matching sign-in form.
For a reverse proxy, forward `/_` and `/_/*` unchanged, preserving the query and cookies.
Do not cache redirects, private pages or Inbox bundles. The worker, manifest and icons remain
available for installation and updates. An existing `/_/inbox/` installation continues to work.

Other open tabs check with the server when you sign out or return to a tab. An unfinished admin
form or mailbox edit stays in its tab behind a sign-in prompt. Use the same account in the new
tab, then return to the form to resume editing and save. Reloading or closing the original tab
discards those unsaved changes.

Create API credentials on the Users page of the project that the script or app will use.
Leave both API variables unset on a fresh install. Startup refuses either variable without a
primary project. A registered primary project still supports provisioning with
`IGLO_EMAIL_API_USER` and `IGLO_EMAIL_API_TOKEN`: it is a user of the primary project, created
while that project has no users, with the Super Admin role, and its token is the value you give.
Like every API user it works only on its own project's host. Set both or neither. Nothing is printed, so keep the token where you keep your
secrets. See [Environment variables](#environment-variables).

A systemd unit, saved as `/etc/systemd/system/iglo.email.service`. On 2026-11-09 it ran as a service in a Debian 13 container with systemd as PID 1
(not on a host): it started, answered `/health`, restarted after `kill -9` and stopped cleanly.

```ini
[Unit]
Description=iglo.email
After=network-online.target
Wants=network-online.target

[Service]
User=iglo-email
Environment=IGLO_EMAIL_DATA_DIR=/var/lib/iglo.email
Environment=IGLO_EMAIL_ROOT_URL=https://news.example.com
EnvironmentFile=-/etc/iglo.email/env
ExecStart=/usr/local/bin/iglo.email serve
Restart=on-failure
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
```

Put the admin variables in `/etc/iglo.email/env`, owned by root, mode 0640, group `iglo-email`,
and remove them after the first start. systemd reads this file as root; a shell run as the account
needs the group. Start the service with the variables in place, then remove them and restart it.
`enable` makes the unit start at boot; without it the service stays down after a reboot:

```sh
systemctl enable --now iglo.email
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:9000/health
```

When it prints `{"data":true}`, the first start with those variables has created the administrator; then
remove the variables and restart:

```sh
sed -i '/^IGLO_EMAIL_\(ADMIN\|API\)_/d' /etc/iglo.email/env
systemctl restart iglo.email
```

One server runs per data directory, because the sending loops depend on it: two servers on one
directory could send a message twice. A second one [refuses to start](#one-process-per-data-directory).
A backup, and the helpers the server starts itself, are read-only and do not count.

## Docker

An official multi-architecture image (`linux/amd64`, `linux/arm64`) is published to GitHub's
container registry on every release: `ghcr.io/iglo-tech/iglo.email:<version>`, and `:latest` for
a version without `-` once that release has been verified and published. GitHub creates such a package as private on its first push, and its owner
must once set the visibility to public (package settings) before the documented anonymous
`docker pull` works. The `ghcr.io/iglo-tech/iglo.email` package was made public for `0.1.0` on
2026-11-09. It wraps the unchanged release executable of the same version.
It runs as the non-root user 65532, keeps its data in the volume
`/data`, listens on port 9000 and has no shell. Prerelease versions are not for production.

```sh
docker volume create iglo-email-data
docker run -d --name iglo-email --restart unless-stopped \
  -v iglo-email-data:/data \
  -p 127.0.0.1:9000:9000 \
  -e IGLO_EMAIL_ROOT_URL=https://news.example.com \
  -e IGLO_EMAIL_ADMIN_USER=admin \
  -e IGLO_EMAIL_ADMIN_PASSWORD='choose-a-long-password' \
  ghcr.io/iglo-tech/iglo.email:2.15.0
```

Put the variables in an env file (`--env-file`) rather than on the command line, so that they stay
out of your shell history. The admin variables are read only while the instance has no admin
account. After the first start,
recreate the container without them. Put the [reverse proxy](#reverse-proxy-and-tls) in front of the published
port. The image sets `IGLO_EMAIL_HOST=0.0.0.0` so that the published port reaches the server, so
publish it only where it should be reachable. The data directory is `/data`, and one container runs per
volume ([one process per data directory](#one-process-per-data-directory)).

Images after 2.7.0 include HTTP-only curl. Its license and contributor list are in
`/usr/share/doc/curl/`. Check `docker exec iglo-email curl --version` against
[curl’s security notices](https://curl.se/docs/security.html) when updating.

Let Docker run the image's built-in `HEALTHCHECK`. It uses curl to send `GET /health` inside
the container, bypassing proxies. It follows the actual listen host and port, including command-line
overrides. The default probe runs every 30 seconds with a 5-second timeout, a 30-second start
period and three attempts. Check Docker’s result or make a separate request on the default port
with these commands.

```sh
docker inspect --format '{{.State.Health.Status}}' iglo-email
docker exec iglo-email curl -fsS --max-time 3 http://127.0.0.1:9000/health
```

The image supports `--read-only` with a writable `/data` volume. Keep Docker’s default private
`/dev/shm` mount for the listener address. It holds no credentials and stays out of backups.

Commands that need the data directory run in a second container on the same volume, which is
only right for those that do not [refuse beside a running server](#one-process-per-data-directory).
A bind mount using `chown 65532` fails or maps to a different host UID under rootless Docker. To
work under both rootful and rootless Docker, run `backup` in the running container and copy the
verified directory out with `docker cp` (or write the backup into a named volume). The host
destination must be owned by the user running `docker cp` (for example `mkdir -p ~/iglo-backups`
without `sudo`), not a root-owned directory.

Backups made with `docker exec` stay inside the data volume, and the image has no shell to remove
them. To keep volume usage bounded using only the executable, reuse one fixed in-volume path and
pass `--force` to replace it on each subsequent run:

```sh
mkdir -p -m 0700 ~/iglo-backups
docker exec iglo-email iglo.email backup --output /data/backups/latest --force
docker exec iglo-email iglo.email backup --verify /data/backups/latest
docker cp iglo-email:/data/backups/latest/. ~/iglo-backups/monday
```

Copy into a destination that does not exist yet, and give each run a new name (`monday`,
`tuesday`, and so on). `docker cp` creates a missing destination and fills it with the backup's
contents. With the `/.` suffix, an existing destination gets those contents merged into it, so a
repeated copy to the same name mixes two backups. Without the suffix, an existing destination
gets the directory nested inside it, as `monday/latest`. `docker cp` does not create the parent
folder either, which `mkdir -p` does above. See the
[`docker container cp` reference](https://docs.docker.com/reference/cli/docker/container/cp/).

`reset-password`, `reset-totp` and `backup --release-hold` refuse while the server runs: stop the
container, run them with `--rm -v iglo-email-data:/data`, and start it again. A
[restore](#restore) likewise runs in a container with the volume mounted. To upgrade, take and
verify a backup, then `docker pull` the new tag, remove the container and run it again with the
same volume and variables; see [Upgrades](#upgrades). To go back, restore the backup with the old
tag.

## Environment variables

| Flag | Variable | Default |
|---|---|---|
| `--port` | `IGLO_EMAIL_PORT` | `9000` |
| `--host` | `IGLO_EMAIL_HOST` | `127.0.0.1` |
| `--data-dir` | `IGLO_EMAIL_DATA_DIR` | `./data` |
| `--root-url` | `IGLO_EMAIL_ROOT_URL` | `http://<host>:<port>` |
| | `IGLO_EMAIL_OOM_SCORE_ADJ` | inherited |
| | `IGLO_EMAIL_ADMIN_USER` | none |
| | `IGLO_EMAIL_ADMIN_PASSWORD` | none |
| | `IGLO_EMAIL_API_USER` | none |
| | `IGLO_EMAIL_API_TOKEN` | none |

Flags win over variables. The root URL goes into every link in every email of the primary project:
set it to the public URL, with its scheme (`https://news.example.com`). Its host is the instance
host. Every other project's root URL is the same URL with that project's hostname in place of the
host, so scheme, port and path are shared. It is the one setting that needs a restart.
Everything else is a setting, which applies at once ([Settings](#settings-instance-and-project)).

On Linux, set `IGLO_EMAIL_OOM_SCORE_ADJ` only if you want the kernel to prefer stopping the
server over other processes under memory pressure. Use decimal digits from `0` to `1000`,
without a sign. This is a minimum. A higher inherited adjustment stays in effect. The server
verifies it before opening the data directory on each start and its child processes inherit it.
An invalid or unavailable adjustment stops startup. Leave it unset to keep the supervisor’s value.

### Settings: instance and project

Settings come in two kinds ([14-projects](design/14-projects.md) section 4, D154):

- **Instance settings** describe the server and the sending account: SMTP servers and DKIM,
  `messaging.max_send_rate`, the SES API keys (`ses.api_region`, `ses.api_access_key_id`,
  `ses.api_secret_access_key`), bounce processing and its providers, receiving mail (`inbox.*`), `security.trusted_proxies`,
  `security.session_duration`, `webhooks.block_private_addresses`, maintenance, slow-query caching,
  the media provider and the admin appearance. They are stored once, in `instance.db`, and every project uses them. Only the instance
  admin changes them: the instance Settings page at `<root URL>/_/admin/instance/settings`, or
  `/api/instance/settings` with the instance session. An API credential is refused there (`401`).
- **Project settings** describe one project's audience and brand: the site name and URLs, the
  sender addresses, consent and privacy, public pages, bounce actions, CAPTCHA, trusted URLs,
  public rate limits, uploads and the public appearance. They are in the project's database:
  Settings in the project's admin, or `GET`/`PUT /api/settings` on its host with its API users.
  Naming an instance key there is a `400` that names it.

<a id="sending-settings-back"></a>**Sending settings back that you have read:** both APIs show a stored secret as `•••`. Sent back like that, or **empty**, it is
kept ([Secrets in the settings](#secrets-in-the-settings)). An SMTP server also needs
its `uuid`, or its password is not kept, and an external source's password is kept only with the same URL and identity. To change one setting, write only that key
(`PUT /api/instance/settings/<key>` or `PUT /api/settings/<key>`).

listmonk's per-campaign pacing keys (`app.concurrency`, `app.message_rate`, `app.batch_size` and the
`app.message_sliding_window*` keys) do not exist: the instance's send queue paces every message
([Sending capacity](#sending-capacity-rate-quota-guard-and-forecast)), and a write naming one is a
`400` on either API.

A script reaches the instance settings with the admin's session. On the instance host (the root
URL's), this signs in and defines `instance` for the calls below; `ADMIN_USER` and
`ADMIN_PASSWORD` are the instance admin's (an admin with TOTP signs in on the page instead):

```sh
BASE=https://news.example.com
jar="$(mktemp)"
nonce="$(curl -fsS -c "$jar" "$BASE/_/admin/instance/login" |
  sed -n 's/.*name="nonce" value="\([^"]*\)".*/\1/p')"
curl -fsS -b "$jar" -c "$jar" -o /dev/null --data-urlencode "nonce=$nonce" \
  --data-urlencode "username=$ADMIN_USER" --data-urlencode "password=$ADMIN_PASSWORD" \
  --data-urlencode "next=" "$BASE/_/admin/instance/login"
csrf="$(awk '$6 == "instance_csrf" { print $7 }' "$jar")"
instance() { curl -fsS -b "$jar" -H "X-CSRF-Token: $csrf" -H 'content-type: application/json' "$@"; }
```

A project's backup holds its project settings only; the instance settings stay in `instance.db`.

A port of 0 (`--port 0` or `IGLO_EMAIL_PORT=0`) asks the OS for a free port. Once the server is
bound it writes one line to stdout, `listening on port <port>`, and only for port 0. A port of 0
needs `--root-url`, because the root URL is set before the bind. The admin pages refuse a POST from
an origin other than the root URL's, so a server on port 0 is for scripts and checks, not for an
operator's browser: a browser must reach the server on the port the root URL names.

The admin pair is read only while the instance has no admin account, and the API pair only while
the primary project has no users; each pair is both or neither. The API token must be 48 letters and digits (`A-Z`, `a-z`, `0-9`), the format of a
generated token. Like one, it is stored only as a SHA-256 digest, and the server never prints it.
The API user's name follows the admin's username rule and must differ from the admin's. A value that
breaks a rule stops the server at startup, and the message names the variable without the value.

### Secrets in the settings

A read serves each stored secret as a mask: one `•` per character. This holds for both settings APIs
and every secret in them: SMTP, bounce mailbox and messenger passwords, DKIM keys, the bounce
providers' keys, the media and inbox S3, SES, OIDC and captcha secrets, and the source password
([D210](design/09-decisions.md#d210-a-masked-secret-sent-back-keeps-the-stored-one-2026-12-22)).

- **Keep:** send the mask back, or an empty value. A read saved back unchanged changes no secret. The
  source password is kept only for the same source URL and identity. An SMTP server, bounce mailbox or
  messenger keeps its password by `uuid`, also when its host or username changes in the same save: to
  move one to another provider, send that provider's password.
- **Set:** send the new value. Any value that holds a character other than `•` is a new secret and is
  stored as sent (the SES key, the inbox S3 key and a DKIM key are also checked for their format). A
  secret made only of `•` cannot be set.
- **Clear:** an SMTP server or bounce mailbox with auth `none`, an SMTP server with an empty `auth_protocol`, `"dkim": null` on an SMTP server, an
  empty SES or inbox S3 key ID or an empty source URL. Removing a server, mailbox or messenger removes its secret.
  The other secrets can be replaced, not cleared.
- **Refused (`400`):** a mask with no stored secret behind it, such as an item copied without its
  `uuid`. Send the secret itself. A save that clears the secret ignores the mask instead.

The instance Settings page's SMTP test (`POST /api/instance/settings/smtp/test`) reads a masked or
empty password the same way: it logs in with the saved server's password, found by `uuid`. It does so
only while the host, port, username, auth protocol and TLS settings are the saved ones; otherwise it
answers `400` and asks for the password. A project's `POST /api/settings/smtp/test` does not read the
instance's password: it refuses a mask with `400` and tests an empty password as it is. With
`auth_protocol` empty or `none`, both tests ignore the password, masked or not, and send without a
login. A test sent without `dkim` goes out unsigned, also when the saved server has a key.

Before this rule (D210), a client that read the settings and saved them back stored the mask as the secret, and
every later login with it failed. The original is gone, so enter such a secret again after the upgrade.

## Data directory

```text
/var/lib/iglo.email/
  iglo-email.lock       the instance lock; holds no data and stays after the server stops
  instance.db           the project registry, with -wal and -shm while it is open
  projects/
    main/               example of an existing primary project
      iglo-email.db     the project's database, with -wal and -shm while it is open
      stage/            IDs of a large subscriber selection while it runs; empty at rest
      uploads/          media files
      inbox/            compressed mail sources and attachments
      .iglo-email-import/  the file of a running import
  backups/              backups with no --output
    pre-migration/      snapshots taken before migrations, of instance.db and each project
    deleted/            the final snapshot of each deleted project: <slug>-<time>.db and .tar
```

The databases hold SMTP passwords, API tokens, password hashes, webhook secrets
and subscriber data, stored as given. Protect the directory with the host's permissions and disk
encryption. Never copy a database of a running server by hand: use `backup`.
`instance.db` also holds the private key that signs push messages, the devices subscribed to them and
the queued notifications. A backup carries all three, so a restored copy notifies the same phones as
the original once its hold is released.

**Earlier data directories are refused.** A data directory with `iglo-email.db` at its root comes
from a release before projects. The server exits nonzero with one line and writes nothing; nothing
converts it (there is no upgrade path from it):

```text
/var/lib/iglo.email is a data directory from an earlier iglo.email: it has iglo-email.db at its root. The data directory layout changed and nothing is converted; start with an empty data directory. An earlier backup is restored into projects/main/ of the new data directory.
```

`instance.db` and each project's database are separate SQLite files. No transaction spans two of
them, and every step that writes both has an order that is safe after a crash in between
([14-projects](design/14-projects.md) section 3).

**Stderr lines name their project.** Every line the server writes to stderr starts with
`[<slug>] `, or `[instance] ` for the instance's own lines, such as `[main] X-Forwarded-For from …`.

### One process per data directory

The server takes a lock on the data directory before it opens the database. While it is held,
a second server exits nonzero with this one line and touches nothing:

```text
/var/lib/iglo.email is in use by another iglo.email process: stop it first
```

The operating system frees the lock when the process ends, also on `kill -9` or a crash, so a
restart needs no cleanup. `iglo-email.lock` staying behind is normal, and a backup does not include
it. Its content does not matter. Do not delete it while a server runs: a process started after
that would get a lock of its own.

| Command | Beside a running server |
|---|---|
| `serve` | Refuses |
| `reset-password` | Refuses |
| `reset-totp` | Refuses |
| `backup --release-hold` | Refuses |
| `backup` | Runs: it only reads the database |
| `backup --verify` | Runs: it reads a backup, not the data directory |
| `--help`, `--version` | Run: they do not use the data directory |

The two commands that refuse also take the lock while they work, so a server started in that moment
refuses too, with the same error. They also refuse while anything else has the database open, such
as a running `backup`.

Run commands as the service user, as this guide does. A lock file first created by root is one the
service cannot write, and the server then stops with `Cannot lock` and that path; `chown` it to the
service user.

**This needs a local filesystem.** The lock is a POSIX file lock. On NFS, SMB and other shared
filesystems it may not reach other hosts or work at all, so two servers on two machines could both
start. SQLite's WAL mode, which the database uses, needs one host in any case. Keep the data
directory on a local disk; a mounted upload directory inside it is fine.

## Command line

One executable, one data directory per command (`--data-dir` or `IGLO_EMAIL_DATA_DIR`). Every
command prints its own options with `--help`.

| Command | What it does |
|---|---|
| `iglo.email [serve]` | Runs the instance: every registered project, the instance pages and the send queue |
| `iglo.email backup [--project <slug>] [--output <path>] [--force]` | Snapshots `instance.db` and every project, or one project, beside a running server ([Backups](#backups)) |
| `iglo.email inbox migrate --help` | [Offline inbox migration](inbox-migration.md) with a stopped whole backup, private approvals, staged verification and rollback before opening. |
| `iglo.email inbox domain-preflight --backup <whole-backup>` | Prints a private [inbox domain inventory](design/16-inbox.md#offline-domain-preflight) as JSON. Run offline as an authorized operator on a stationary whole backup with the current project schema and supported instance schema 7, 8 or unmarked 9 with empty instance mail. No migration or ownership assignment. |
| `iglo.email backup --verify <path>` | Checks a backup read-only and prints its versions and holds |
| `iglo.email backup --release-hold --consent-reconciled [--project <slug>]` | Ends a restored database's hold: `instance.db`'s, or that project's; exits 3 while a database is still held ([Restore](#restore)) |
| `iglo.email reset-password --user <name>` | Sets a password read from stdin. The admin's name changes the admin account in `instance.db` and its copy in every project, and removes every push device; any other name is a user of the primary project ([Locked out](#locked-out-of-a-restored-install)) |
| `iglo.email reset-totp --user <name>` | Turns a user's TOTP off, with the same rule for the admin's name ([Lost TOTP device](#a-user-lost-their-totp-device)) |
| `iglo.email --help`, `--version` | Print the help or the version |

`reset-password`, `reset-totp` and `--release-hold` need the server stopped and take the instance
lock while they work. A user of a project other than the primary has no command of its own: the
admin resets it from that project's Users page, or the user takes the email reset.

## Projects

One server runs several projects ([14-projects](design/14-projects.md), D142): each has its own
database, subscribers, lists, campaigns, templates, users and API credentials, and its own hostnames.
SMTP, the send rate and the SES account are the instance's ([Settings](#settings-instance-and-project)).
The registry starts empty. Creating the first project works exactly like adding another.
Existing installations keep their registered projects, including any primary project named `main`.

**Adding a project** needs no restart. On the instance host, `/_/admin/instance/projects` (the
Projects page, after the instance login) lists every project with its hostnames and its queued
marketing mail, running campaigns and messages sent in the last 24 hours; **New project** takes:

- a **slug**: lowercase letters, digits and hyphens, at most 40; it names the directory
  `projects/<slug>/` and never changes;
- a **name**, shown in the project's admin header;
- a **hostname**: lowercase, no port; every new link and Message-ID of the project uses it, and it
  never changes;
- optional **extra hostnames**, which serve the project too but are never used for new links.

Admin bookmarks on an extra hostname open on the project's main hostname so the sign-in form
uses the configured origin. Sessions stay on their original hosts. Existing subscriber links
on the extra hostname continue to work there.

The project is created, migrated and seeded as a fresh install (default templates and settings,
and the admin's copy), and serves its hostname at once. Its root URL is the instance root URL with
the host replaced: scheme, port and path are kept. Only the primary project may have the instance
host, and there is at most one primary: a project can be made primary only when none exists, on
the instance host. In each project's admin the header shows its name, and its menu opens any other
project through the instance host without a second sign-in.

**DNS and TLS per project.** Point each hostname at the server, either one record per project or a
wildcard (`*.mail.example.com`) with a matching wildcard certificate, and give the reverse proxy a
`server_name` for each (or the wildcard) that passes `Host` through
([Reverse proxy](#reverse-proxy-and-tls)). Each project's `app.from_email` domain must be a verified
identity in the instance's SES account ([Sending with Amazon SES](#sending-with-amazon-ses) steps
1–3), since every project sends through the one SMTP configuration. The SNS topic for bounces stays
one for the whole account ([Amazon SES bounces](#amazon-ses-bounces)).

**What is the instance's and what is a project's.** The instance host (the root URL's) serves the
instance pages with the instance session. Either administrator sign-in on the shared host starts it.
A project session alone cannot open these pages.

| Page | Path | What |
|---|---|---|
| Projects | `/_/admin/instance/projects` | Every project, create, rename, extra hostnames, delete |
| Sending | `/_/admin/instance/sending` | The effective rate, the SES account, the quota guard and the 24-hour forecast ([Sending capacity](#sending-capacity-rate-quota-guard-and-forecast)) |
| Settings | `/_/admin/instance/settings` | The instance settings ([Settings](#settings-instance-and-project)) |
| Logs | `/_/admin/instance/logs` | The instance's lines and every project's ([Logs](#logs)) |
| Account | `/_/admin/instance/account` | The admin's password and TOTP, for every project at once |

Everything else (subscribers, lists, campaigns, templates, sequences, sends, webhooks, media, users,
roles, the project's settings and its API and MCP) belongs to one project and is on its host.

**No project script on the instance host** ([D200](design/09-decisions.md#d200-no-project-authored-script-in-the-instance-origin-b172-lead-2026-11-27)).
The admin's password, TOTP code and instance session are typed and sent on the instance host, and the
primary project's pages are served on the same host, so the primary project's
`appearance.public.custom_js` does not run there: on the instance host and on any host no project
claims, `/public/custom.js` answers an empty script. It still runs on the primary project's extra
hostnames and on every other project's host, once the instance admin has saved it (D201). The instance login and 2FA pages load neither
`/public/custom.css` nor `/public/custom.js`; the primary project's public pages still load its
custom CSS. Uploaded files, archived campaigns and previews never run as scripts on any host
([Uploads](#uploads)).

**Custom code and sign-in pages** ([D201](design/09-decisions.md#d201-custom-code-is-the-instance-admins-and-authentication-pages-load-none-b172-lead-2026-11-27)).
The admin account signs in on every project's host, so each project's public custom CSS and
JavaScript is set only by the instance admin: on Projects, open a project's **Edit** dialog and use
**Public custom CSS** and **Public custom JavaScript** (or `PUT /api/instance/projects/<slug>/appearance`
with the instance session). A project's Settings page shows no editor for them, and its settings
API refuses a change to either. No sign-in, two-factor, forgot-password or reset page, on any host,
loads custom CSS, custom JavaScript or the project's favicon, and none can be framed. Public
custom JavaScript stored before this rule is served as an empty script on every host until you
review and save it: the dialog says **Held back** while it is (see the upgrade note). Changing the
admin's password or email, or turning on its two-factor authentication, from a project's Profile
page asks for the current password; the instance Account page is unchanged.

**Editing** renames a project and replaces its extra hostnames. Removing an extra hostname makes
links in mail already sent from it stop working: the host then reaches the primary project, as any
host no project claims. To move a project to a new domain, add the new name as an extra hostname
first; the main hostname itself never changes.

**Deleting** asks for the slug. The project leaves the routing table at once and its sending
stops: slots it reserved go to the other projects, and a message of it still waiting for its start
goes back to its queue unsent (it is kept in the final snapshot). The requests it is answering
finish, a message already handed to SMTP gets at most 5 seconds and is otherwise recorded as
`unknown`, never resent, and its other background work stops under the usual stop deadlines. Then
its database
moves to `backups/deleted/<slug>-<time>.db`, with `<slug>-<time>.tar` holding its uploads, inbox and any
other file of its directory, before `projects/<slug>/` is removed. Keep those files even after a project is
brought back: they also tell the server the instance has had several projects ([Restore](#restore)).
A start that cannot list `backups/deleted` (a file there, or no permission) still serves, writes
`[instance] backups/deleted cannot be listed`, and applies the rules for several projects until a start can list it again. Its hostnames then answer as
unclaimed hosts.

To bring one back, create a project with the same slug and hostname, then stop the server.
Choose the matching snapshot and tarball in `backups/deleted/`. In this example replace the
sample name with the actual name, including any numeric suffix. Keep the newly created project
directory aside until you have checked the restore. Extract **as the service user**. The private
0700 directories and 0600 files would otherwise belong to root and could prevent startup.

```sh
set -eu
cd /var/lib/iglo.email
archive=backups/deleted/newsletter-2026-12-22T11-00-00.000Z
project=projects/newsletter
test -f "$archive.db"
mv "$project" newsletter.before-recovery
install -d -o iglo-email -g iglo-email -m 0700 "$project"
install -o iglo-email -g iglo-email -m 0600 "$archive.db" "$project/iglo-email.db"
runuser -u iglo-email -- tar -xf "$archive.tar" -C "$project"
sync
```

Omit the tar step only if deletion had no files to archive. GNU `tar` warns about timestamps
before 1970 and restores them. Start the server again and check the restored project.

Deleting the primary project leaves the instance without one: hosts no
project claims answer `404`, `/health` still answers, and `/_/admin` leads to the Projects page; a
restart does not recreate `main`.

The same actions are JSON routes for a script with the instance session
([Settings](#settings-instance-and-project) shows how to sign in): `GET`/`POST
/api/instance/projects`, `PUT /api/instance/projects/<slug>` with `name` and/or `extra`, and
`DELETE /api/instance/projects/<slug>` with the body `{"confirm":"<slug>"}`. API credentials are
refused (`401`), as on every instance route.

**A directory without a project.** A directory under `projects/` that the registry does not name
(a crash during a create or a delete, or a copy placed there by hand) is never served. Each start
writes `[instance] projects/<name> has no registry row: it is not served`, and the Projects page
lists it. Move it away, or bring it back as a deleted project is brought back. Its presence tells
the server the instance has had several projects, as a deleted project's snapshot does. A delete
that stopped part way may leave the project's database there: one that stopped while removing the
directory may already have removed it, in the filesystem's own order. When it is there and the
delete took its snapshot in `backups/deleted`, the snapshot is a separate copy, so opening the
database does not change the snapshot. A delete that stopped before taking the snapshot (it removed
the registry rows, then failed, and the server restarted) leaves no snapshot: that database is the
project's only copy. Only a
directory whose name could be a project's slug (lowercase letters, digits and `-`) counts: a
`lost+found` (when `projects/` is its own filesystem) is ignored. A `<slug>-<time>.db.partial` in
`backups/deleted` is a copy a delete stopped by a crash left; it is never a snapshot, and the next
delete of that slug removes it (it is safe to delete by hand).

**Logs.** `/_/admin/instance/logs` shows the instance's own lines and the latest lines of every
project, each labelled with its slug; a project's Logs page still shows only its own.

## Reverse proxy and TLS

iglo.email serves plain HTTP. Keep it on `127.0.0.1` and terminate TLS in a reverse proxy. An
example for nginx. On 2026-11-09 it ran verbatim in front of the service, with a self-signed test
certificate in place of Let's Encrypt's: the admin login, `/health`, a media upload and download,
and the public subscription page all worked through it:

```nginx
server {
    listen 443 ssl;
    server_name news.example.com;
    ssl_certificate     /etc/letsencrypt/live/news.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/news.example.com/privkey.pem;
    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:9000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

**A proxy that reuses its connections to iglo.email must drop idle ones first.** iglo.email closes a
connection about 10 seconds after its last answer. A request that a proxy sends on it at that moment
is lost, and the visitor may get a `502`. The example above opens a new connection for each request, so
it needs nothing. If you point `proxy_pass` at a named `upstream` block instead, nginx reuses
connections (by default since 1.29.7, before that with `keepalive`) and keeps idle ones for 60
seconds. Add `keepalive_timeout 5s;` to that block. In Caddy, set `keepalive 5s` in the `http`
transport of `reverse_proxy` (default 2 minutes). In Traefik, set
`forwardingTimeouts.idleConnTimeout` to `5s` in the `serversTransport` the service uses (default 90
seconds). For any other proxy, set its idle timeout towards iglo.email to less than 10 seconds.

**The proxy must pass `Host` through** (`proxy_set_header Host $host;` above). The server picks the
project a request belongs to by its `Host` header alone, lowercased and without the port; it ignores
`X-Forwarded-Host`. A host that no project claims, including the address a health check calls, is
served by the primary project, so a single install behaves as before whatever host reaches it.
Without a primary project such a host serves only the instance (its pages, the SES webhook and
`/health`), sends `/_/admin` to the Projects page, and gives every other path a plain
`404 page not found`. A proxy that rewrites `Host` to the
upstream's address sends every request to the primary project; one that passes `Host` for some
`server_name`s only must cover every project's hostname and extra hostname.

Behind a proxy every visitor arrives from the proxy's address, so one client's rate limit would
stop all of them. List the proxy in `security.trusted_proxies` ([D60](design/09-decisions.md#d60-explicit-trusted-proxies-for-client-addresses)).
It is empty by default, and `X-Forwarded-For` is ignored until it is set. It takes IPs or CIDRs and
refuses a zero prefix. It is an instance setting: on the instance Settings page under Security,
or with the `instance` session of [Settings](#settings-instance-and-project):

```sh
instance -X PUT -d '["127.0.0.1"]' "$BASE/api/instance/settings/security.trusted_proxies"
```

Public rate limits, login limits (the instance login's too) and `privacy.record_optin_ip` all use
the address found this way.

## Deploying behind a reverse proxy or PaaS

A checklist for a platform that puts its own proxy in front of the container, such as a PaaS with a
built-in router. The steps below are generic; the [reverse proxy](#reverse-proxy-and-tls) section
above has the same settings for nginx.

1. **Root URL with its scheme.** `IGLO_EMAIL_ROOT_URL` is a full URL, such as
   `https://news.example.com`. A bare host stops the server at startup, with a message that names
   the value and the fix, for example `Invalid root-url "news.example.com": expected an absolute
   http:// or https:// URL, such as https://news.example.com`. The server does not guess the scheme,
   because a wrong one breaks every link and cookie. On Coolify, use `SERVICE_URL_<NAME>`, which
   includes the scheme, not `SERVICE_FQDN_<NAME>`, which is a bare host.
2. **Trusted proxy.** Without it, every visitor appears to come from the proxy, so one visitor's rate
   limit blocks all of them. List the proxy's network in `security.trusted_proxies` as a CIDR, for
   example `172.18.0.0/16`, as [above](#reverse-proxy-and-tls) describes for a single address. Do not
   list the proxy's single address alone: Docker assigns a container its address from the network
   when it starts, so a recreated proxy (any redeploy does this) gets a new one, the old entry no
   longer matches, and every visitor appears to come from the proxy again. Find the subnet with
   `docker network inspect <network> --format '{{range $i, $c := .IPAM.Config}}{{if $i}}{{"\n"}}{{end}}{{.Subnet}}{{end}}'`,
   which prints one subnet per line (a dual-stack network has an IPv4 and an IPv6 line; list each
   one that the proxy's traffic uses, normally the IPv4 one). On Coolify, a Compose service gets its
   own network, named by the service's UUID, and the proxy joins it, so use the network the proxy and
   the app share. To find its name, run `docker inspect <app-container> --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}'`,
   which prints the networks the app's container is on, and take the one the proxy also joins. To
   check that the proxy is on it, run `docker network inspect <network> --format '{{range .Containers}}{{.Name}} {{end}}'`,
   which lists the containers on that network (`docker network ls` shows only names). Then run the
   `docker network inspect` command above on that name. Until the proxy is listed, the server logs one line that names the address the request came
   from; it logs again only after the list changes.
3. **Private webhook targets.** A webhook whose target resolves to a private, loopback, link-local or
   unique-local address is refused at delivery, with no request sent, and a redirect is not followed
   ([D122](design/09-decisions.md#d122-personal-pages-send-hardening-headers-export-mail-is-throttled-per-subscriber-and-private-webhook-targets-are-refused-by-default-lead-2026-11-20)).
   That covers a platform's internal service names and the cloud metadata address `169.254.169.254`.
   Leave `webhooks.block_private_addresses` on, which is the default, unless a receiver you run is on
   a private network. Turn it off then, on the instance Settings page under Security, or with
   `PUT /api/instance/settings/webhooks.block_private_addresses` and the body `false` (an instance
   setting, [Settings](#settings-instance-and-project)). Each start names each webhook the block
   refuses ([Upgrades](#upgrades)). An external source URL goes through the same block; the instance
   key `sources.private_hosts` names the host names a source URL may use to reach a private address
   while the block stays on (webhooks never use it). List only host names whose DNS you control,
   because a listed name may resolve to any private or link-local address, including the cloud
   metadata address, on any port. In the source, guests must not be able to read the events
   collection or the recipients view: set their list and view rules to the service account only
   (for example `@request.auth.collectionName = "services"`). PocketBase reads a revoked or expired
   token as a guest, and iglo.email confirms its token only after a short or empty answer, so a
   guest-readable collection could answer a revoked token with a full page of what guests see, and
   a condition would count too few records. The source's "Test connection" reads each of them once
   without a token and fails the step, naming the collection, when anything comes back
   ([D172](design/09-decisions.md#d172-sequences-and-conditions-on-a-source-b150c-lead-2026-11-25)).
4. **Health probe.** `GET /health` answers `200` with `{"data":true}` and needs no credential.
   Keep the image’s health check when the platform supports it. Leave any shell-based override
   off because there is no `/bin/sh`. An external HTTP probe can use the same path.
   Its `X-Iglo-Email-Ses-Events` header tells whether SES events are arriving ([SES events and deliverability](#ses-events-and-deliverability)).
5. **One container per volume.** Each data directory has one server ([one process per data
   directory](#one-process-per-data-directory)). A rolling deploy that starts the new container
   before the old one stops fails on the lock; stop the old one first.
6. **Scheduled backups run without a shell.** The image has no shell, so a scheduler must start the
   executable with its arguments, not a shell line. The invocation is
   `iglo.email backup --output /data/backups/latest --force`, then
   `iglo.email backup --verify /data/backups/latest`, as in [Docker](#docker). On Coolify, a scheduled
   task must have its shell option off. A scheduler that runs one command per task schedules the
   verify as its own task a few minutes after the backup, with exactly that command, so a backup that
   does not verify fails its task the same night; `--verify` exits nonzero when it does not verify.
7. **Bootstrap variables.** Remove `IGLO_EMAIL_ADMIN_*` and `IGLO_EMAIL_API_*` after the first start,
   and restart. The server ignores them from then on. To change the API token, create a new API user
   under Users, which shows its token once, switch the integration to it, and delete the old one.
8. **First test mail, opened in a real inbox.** Send a sequence-step or campaign test to your own
   mailbox and look at the links and images in the received message. Test sends are never tracked
   by iglo.email, so their links must point straight at your site. A link through
   `*.awstrack.me`, or a 1×1 image from an SES domain, means SES engagement tracking (Virtual
   Deliverability Manager) is on for the account or the configuration set. SES rewrites the mail
   after it accepts it, so iglo.email cannot see or report this; only the delivered message shows
   it. Switch it off for your configuration set as [Sending with Amazon SES](#sending-with-amazon-ses)
   describes (`put-configuration-set-vdm-options` with `EngagementMetrics=DISABLED`).

## External sources

An application whose users and their activity live in PocketBase or iglo.base can let a project
read them there instead of posting events to `/api/events`
([15-external-sources](design/15-external-sources.md), D169 to D174, D187 to D190). iglo.email
subscribes to new events records, reads users' addresses and names from a recipients view, and
reads history for sequence conditions. It copies no events. One source per project; a sequence uses
pushed events or the source, never both.

**Connectors.** A project names the backend it reads through its connector (`source.connector`):

| Connector | Backend | Tested against |
|---|---|---|
| `pocketbase` (PocketBase) | PocketBase | 0.40.5 |
| `iglo.base` (iglo.base) | iglo.base, an API-compatible Bun port of PocketBase 0.42.3 | 1.3.0 |

Choose the one your application runs: both read the same collections, views, rules and fields, so
the steps below apply to either, and the settings and "Test connection" are the same. They differ
only in what the backend does, which iglo.email handles on its own (D189, D190): iglo.base refuses
a revoked token (`401`) where PocketBase reads it as a guest, and iglo.base closes a realtime
connection that falls 8 MiB behind, which iglo.email treats as a routine reconnect and catches up.
A source moved from PocketBase to iglo.base (or back) with the same data only needs its connector
changed. Where the steps below say PocketBase, read your backend.

**0. Turn the module on.** External sources are a module the instance turns on or off
(`sources.enabled`, D188): on the instance Settings page under Security, "External sources", or the
instance's `PUT /api/instance/settings/sources.enabled` with the body `true`. A new instance starts with it off; an upgrade from a release
before 2.3.0 turns it on when a project already names a source URL, so a running source keeps
working. While it is off no project reads a source: there is no stream, catch-up or retry loop, the
project Settings page has no Source tab, `source.*` keys are absent from `GET /api/settings` and a
write naming one is a 400, the source routes answer 404 and their MCP tools are not listed, and an
external sequence cannot be created. Nothing is lost: the source settings, the stream's markers and
retry queue stay, and existing external sequences keep their enrollments, held (not advanced, not
ended; their 72-hour outage window starts again when the module is back on). Turned on again, each
stream catches up from its marker, so records made meanwhile are delivered once, and the held
enrollments continue.

While the module is off, a project that still stores a source (a connector and a URL) cannot check
its source-linked subscribers (those with an external ID) for the source's opt-out or for having
left, so it sends them nothing. A campaign skips them as `subscriber_unavailable` (they are not sent
it later) and writes one "campaign recipients skipped: external sources are off" line per run; a
sequence step to one of them waits, unsent and not ended, and runs with its send-time check once the
module is on again. Subscribers without an external ID are sent as usual. A project whose source is
gone for good should have it cleared (connector None) while the module is on, rather than be left
held.

A restore needs the switch too. A project backup that stores a source, restored into an instance
whose module is off (a new 2.3 instance starts with it off), is held as above. At start it writes
one "Source held: external sources are off on this instance" line. Turn `sources.enabled` on after
the restore.

**1. The service account.** In PocketBase, create an auth collection for iglo.email (for example
`services`) and one record in it with an email and a strong password. iglo.email signs in as it.
Do not use a superuser.

**2. The events collection.** The collection your application writes activity to (default name
`events`), with these fields (names can be mapped in the settings):

| Field | Type | Meaning |
|---|---|---|
| `user` | relation to your users collection | Whose event it is |
| `name` | text | The event name a sequence's trigger, `exit_on` or a grant rule names |
| `data` | JSON | The event's data (`data.*` in conditions and grant rules) |
| `occurredAt` | date | When it happened; records without one are ignored |
| `key` | text, optional | An idempotency key |

An index on `(user, name, occurredAt)` keeps condition reads fast. Records must keep the
`created` autodate field PocketBase adds: the stream catches up on it after a reconnect.

**3. The recipients view.** A view collection (default name `recipients`) with one row per user who
may receive mail, keyed by the user's ID, giving `email`, `name` and optionally an opt-out field.
Read addresses here, not from the auth collection, which hides `email` from other accounts. Leave
out users who are leaving, so that a deleted or deactivating user is absent:

```sql
SELECT u.id, u.email, u.name, u.marketingOptOut AS optOut
FROM users u
WHERE u.deletedAt = '' OR u.deletedAt IS NULL
```

The opt-out field is "set" unless it is null, missing, `false`, `0`, `""`, `"0"` or `"false"`. A set
opt-out refuses grants (step 6) and blocks marketing at send time: a marketing sequence step ends
`unsubscribed` and a campaign skips the person (`unsubscribed`), while transactional steps still
send. iglo.email changes no list membership for it, so clearing the field in your application lets
marketing reach the person again. An opt-out ends the marketing enrollment, as a withdrawn consent
does: a user who clears the field is not put back into it, but still gets later campaigns and any
new enrollment their next trigger starts.

**4. Rules.** Set the list and view rules of the events collection and the recipients view so that
only the service account can read them, for example
`@request.auth.collectionName = "services"`. Guests must read nothing: PocketBase answers a revoked
token as a guest, and a guest-readable collection would let a condition count too few records.
"Test connection" checks it (see the private-address paragraph under
[Deploying behind a reverse proxy or PaaS](#deploying-behind-a-reverse-proxy-or-paas)). It sees
rows, not rules: the service account cannot read a collection's rules, so a guest-readable
collection with no rows yet passes, and a rule changed after the check is never checked again.
Check the rules in PocketBase's dashboard whenever you set or change them.

**5. Leaving users (optional).** To remove a subscriber as soon as the user leaves, name the users
collection and a filter that matches a leaving user, for example `deletedAt != ''`. iglo.email
subscribes to it and removes the subscriber when a user starts matching. PocketBase broadcasts
nothing for a hard delete, so iglo.email also checks at send time: a user the recipients view no
longer has is removed before anything is sent. Either way a person who had unsubscribed or been
blocklisted leaves a suppression, so a returning user is not mailed marketing again without opting
in. That suppression names the address and the user ID the person had when they left. The person's
own double opt-in confirmation lifts it. `DELETE /api/suppressions` lifts it by address only, so
for a user who came back under a new address, send the address they had when they left: the new
one removes nothing (`{"removed": 0}`).

**6. Settings.** On the project's Settings page, "Source" tab (or the `source.*` keys of
`PUT /api/settings`, [with every secret you don't change masked or empty](#sending-settings-back)): the connector (`source.connector`: `pocketbase` or `iglo.base`; none means no source), the URL (a direct internal URL is best, because a proxy that cuts quiet
streams makes the stream reconnect more often; it must use a host name, not an IP address, because
`sources.private_hosts` takes only host names: use `http://localhost:8090`, not
`http://127.0.0.1:8090`), the auth collection, identity and password, the
events and recipients mappings, the users collection and filter, and the grant rules. A grant rule
says "an event named E, with these `data.*` equalities, adds the user to these lists": it is how
consent reaches iglo.email. A rule can name only lists that exist, and a fresh install has none, so
create the lists first: the save fails with a message naming a list that does not exist. A grant
never overrides an unsubscribe, a suppression, a blocklist or a set opt-out, and does not add to
double opt-in lists. Save, then press "Test connection". It signs
in, reads one row of each collection, names any field that is missing and fails a step a guest can
read. When PocketBase runs on a private address (a Docker service name, `localhost`) and the
webhook private-address block is on, add its host name to `sources.private_hosts` on the instance
Settings page under Security. That setting rejects IP addresses, so the source URL needs a host
name.

**7. Sequences.** Create a sequence with source `external`: its trigger is an event name with
optional `data.*` equalities and an optional `trigger.condition` read from the source when the
event arrives. Steps can use conditions, aggregates and the `recipient` condition kind against the
source. A user gets a subscriber the first time an event grants a list or starts a sequence: events
that do neither create nothing. Step templates must be Transactional-type templates. A new sequence
is a draft: activate it, or its trigger starts nothing. A marketing step also follows the project's
marketing frequency cap (`marketing.min_interval`, default 7 days): when marketing steps are only a
short wait apart, a later one is deferred until the cap allows it (or skipped, under the step's
`skip` cap policy), so it does not go out when its wait ends.

**Address conflicts.** When the address the view gives a user is held by another subscriber,
iglo.email resolves it as it writes the user's subscriber, when an event arrives or at send time:

- The holder is linked to a user the view has at another address: the holder moves to that
  address. When the two users swapped addresses, both rows are swapped in one step. Each row keeps
  its own status, lists and unsubscribes.
- The holder is gone: it has no `external_id`, its user is no longer in the view, or its
  `external_id` is one PocketBase cannot have (an ID your application set through pushed events,
  for example `crm:42`, before the project used a source or while it has one). Its enrollments end.
  Its row becomes the user's, or, when the user already has one, its blocklist and unsubscribes
  move onto the user's row and it is deleted. Either way no subscriber has the old ID any more:
  later pushed events for it get 404 (no `email`, so no row to update) or 409 (the address is held
  by the user's row). One that carries an `email` no subscriber holds creates a new subscriber
  with that ID, which the source absorbs again the next time its address meets a user's.
- Anything else fails that event for good, with an attention line: two live users with one
  address, a holder moving to an address a third subscriber holds (a rotation through three or more
  users), or a new address in a domain the privacy domain policy blocks. The policy is checked again
  as the address is written, so a domain blocklisted meanwhile still stops it. To get the user's
  later events through, edit one subscriber's address by hand.

A subscriber whose own `external_id` is an ID PocketBase cannot have is not a source user: a
campaign skips it (`subscriber_unavailable`) and a sequence step ends `source_error`, each with an
attention line. Set its `external_id` to the user's PocketBase ID, or clear it.

**Send time.** For every sequence step and campaign to a subscriber with an `external_id`, the
address and name are read from the recipients view just before the mail is rendered, so a renamed or
re-addressed user gets the mail at the new address with the new name
(`{{ subscriber.name | first_name | default: "there" }}` gives a safe greeting). A new address held
by another subscriber is resolved as when an event arrives (the old holder is moved, or its
blocklist and unsubscribes are carried over and it is deleted). When the source cannot be read:

- a sequence step waits and retries with backoff, sending nothing. After 72 hours of one outage the
  enrollment ends `source_error`, with an attention line.
- a campaign hands the current batch back unsent and waits (5 s, doubling to 5 minutes). It stays
  `running`, and one attention line says it is waiting for its source. When the source answers, it
  continues where it stopped, and every recipient gets the campaign once.
- a recipients view that PocketBase refuses (a renamed collection or field, a changed rule) pauses a
  campaign with an attention line. Fix the settings and resume it. A sequence step treats the same
  refusal as an outage: it waits and retries within the 72-hour window, then the enrollment ends
  `source_error`. Fix the settings within that window and the step sends.
- a user the view has with no valid address, or with a new address in a domain the privacy domain
  policy blocks (also one blocklisted while a campaign batch is read), ends a sequence enrollment
  `source_error` at once, and a campaign skips that person (`subscriber_unavailable`) with an
  attention line and sends the rest of the batch without waiting.

**Monitoring.** Attention lines (the Logs page and stderr) report a stream that cannot connect for
15 minutes or that the source refuses, records that failed for good, enrollments ended
`source_error`, and campaigns waiting for or paused by the source. Routine reconnects are not
reported.

## API user for an app integration

An app that posts events, sends transactional mail or provisions the install should have an API user
of its own, with only the permissions its job needs. Then a leaked token exposes that job and nothing
else. Create the user under Users, or with the bootstrap variables for the first one, and give it a
user role under Roles. Each operation in `/api/openapi.json` lists its permissions in
`x-required-permissions` (any one of them is enough) and, where it needs more, in
`x-also-required-permissions` (one from each group as well). The sets below are the operations of
each job.

- **Events and grants** (`POST /api/subscriber-events`, `POST /api/subscriber-events/batch`):
  `subscriber_events:create`. An event that grants consent on a single opt-in list
  ([D99](design/09-decisions.md#d99-events-grant-consent-on-single-opt-in-lists-lead-2026-11-16))
  also needs `subscribers:manage`, and the list manage scope on each granted list: a list role with
  `list:manage` on that list, or the user role `lists:manage_all`, which gives that scope on every
  list.
  An event's profile fields (`name`, `attribs`) are written to the subscriber it names, by its
  external ID or its e-mail, with `subscriber_events:create` alone: list scope limits the grants and
  the claim of an external ID, and nothing else in an event (D129, D138). A caller that manages no
  list still updates a subscriber's name and attribs, and gets the subscriber's numeric ID back.
- **Transactional mail** (`POST /api/tx`): `tx:send`. That is the only permission the operation names.
- **Suppression removal** (`DELETE /api/suppressions`, B124, D125): `suppressions:manage`, and
  nothing else. `subscribers:manage` does not allow it. The built-in Super Admin holds the permission;
  no default role does, so a role that removes suppressions is a deliberate grant. Give it only to a
  credential that acts on people's explicit requests.
- **Provisioning** (templates, sequences, lists, settings, webhooks and media):
  - templates: `templates:manage`, and `templates:get` for listing, fetching and previewing;
  - sequences: `sequences:manage`, and `sequences:get` for reading and previewing a step; a step's
    test send also needs `tx:send`;
  - lists: `lists:manage_all`, and `lists:get_all` for reading lists;
  - settings: `settings:manage`, and `settings:get` to read them first;
  - webhooks: `webhooks:manage`, which covers reads too;
  - media: `media:manage`, and `media:get` for listing and downloading.

  The `get` permissions are the reads the same job makes; leave one out and the job's first read
  is refused with `403`. The sample role under [MCP](#mcp-model-context-protocol) includes all of them.

## Retrying API errors

Every API error answers `{"message": …, "code": …}`. Branch on `code`, not on `message`; the codes
are listed in [07-api-and-ui.md](design/07-api-and-ui.md#error-codes) and in the OpenAPI document.
Which statuses are worth a retry:

- **Permanent**, so a retry fails the same way until the request changes: `400`, `401`, `403`,
  `404`, `409`, `413` and `422`. Fix the request, the credential or the data first. A `409` is
  permanent except three codes that name a race, not the request: `subscriber_changed` (a send's
  subscriber changed as it was prepared), `test_running` (a sequence test for this subscriber is
  still running) and `upload_changed` (the upload path changed during the upload). Retry those
  with backoff, as a transient error.
- **Transient**, worth retrying with backoff: `429`, `503`, the other `5xx` and network errors
  (a connection that fails or resets before an answer). Every `429` and `503` sends `Retry-After`
  in seconds; wait at least that long, and back off from there.

A `503` with `code` `held` is not transient: sending is held after a restore until an operator
reconciles the gap and releases it ([Restore](#restore)). Retrying it does nothing until then.
A `403` with `code` `invalid_credentials` means the API token or session is wrong or unknown; it
is permanent until the credential is replaced, and `permission_denied` is a valid credential
without the permission.

A write that carries an `idempotency_key` is safe to retry, and a retry returns the first answer
without changing anything: `POST /api/subscriber-events` and its batch
([05-sequences.md](design/05-sequences.md#events-api)), and `POST /api/tx`. A write without a key
is not: a retry after an unknown outcome may write twice. The server never retries a marketing send
itself, since those are at-most-once ([D12](design/09-decisions.md#d12-marketing-delivery-is-at-most-once)).

## Sending with Amazon SES

This is the one path to good deliverability (D89). Easy DKIM signs each message, a custom MAIL FROM
domain lets SPF align, DMARC states the policy, SMTP credentials send, and the send-rate cap matches
the account. Amazon SES is the only sending provider. Use one AWS region throughout: the identity,
the SMTP endpoint and the SNS topic must all be in the same region. Do the steps in order. The AWS
pages each step follows are listed under [References](#references); they were checked on
2026-11-08.

1. **Verify the domain with Easy DKIM.** In SES, open Identities, create a domain identity and keep
   Easy DKIM on. SES signs with a 2048-bit key by default. On the identity's Authentication tab,
   take the three CNAME records SES shows and publish them with your DNS provider, copying each
   value exactly. Each value is the DKIM token followed by SES's signing domain, for example
   `<token>.dkim.<region>.amazonses.com`. Wait until the identity is verified, which can take up to
   72 hours. SES signs outgoing mail with this key, so leave `smtp[].dkim` empty (see
   [Compatibility](#compatibility-signing-in-igloemail)).
2. **Set a custom MAIL FROM domain.** Choose a subdomain of the verified domain that you use for no
   other mail, for example `bounce.example.com`, and set it on the identity's "Custom MAIL FROM
   domain" pane. Publish two records on that name:
   - MX `bounce.example.com` with the value `10 feedback-smtp.<region>.amazonses.com`
   - TXT `bounce.example.com` with the value `"v=spf1 include:amazonses.com ~all"`

   SPF alignment needs the MAIL FROM domain to match the From domain, so without this step the
   message's SPF check does not align with your From address. Wait until the MAIL FROM status is
   Success. SES keeps checking for up to 72 hours; if it shows Failed, fix the records and set the
   domain again.
3. **Publish DMARC, unless there is a record already.** Run `dig +short TXT _dmarc.example.com` first. If it prints a
   record, keep that one and add none, also if the SES console offers you one: with two, receivers ignore both, and
   your present policy is gone. If it prints nothing, add one TXT record `_dmarc.example.com` with
   `v=DMARC1; p=none; rua=mailto:dmarc-reports@example.com`, using a mailbox you read. DMARC passes
   when SPF or DKIM passes and aligns with the From domain, and with steps 1 and 2 both align. Start
   with `p=none`, read the aggregate reports for several weeks, then move to `p=quarantine` and
   finally `p=reject`. AWS recommends this phased rollout. Do not set `aspf=s`, because the MAIL FROM
   subdomain aligns with the From domain only in relaxed mode.
4. **Create SMTP credentials and add the server.** In SES, open SMTP settings and choose Create SMTP
   credentials. The SMTP user name and password are not your AWS login, and SES shows the password
   only once, so download the credentials then. Set SMTP servers on the instance Settings page under
   SMTP, choose a sending project and send a test from its default address. The defaults are placeholders. Add a server with host
   `email-smtp.<region>.amazonaws.com`, port 587 with STARTTLS (or 465 with TLS), and those
   credentials. Change the default `app.from_email` (`Newsletter <noreply@example.com>`, the
   placeholder for a new install in `src/settings/defaults.ts`) to an address on the verified
   domain, and use that domain for
   campaign From addresses too, because SES refuses mail from any other address.

   **For a printer, a website form or another program,** create separate credentials the same way, one
   IAM user each. The SES console puts the new user in a group that may send from **every** verified
   identity in the account. Before you enter the credentials anywhere, open that user in IAM, remove it
   from the group (leave the group itself alone: iglo.email's user may be in it) and give the user this
   inline policy, with your region, account ID, domain and the device's one From address:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": "ses:SendRawEmail",
         "Resource": "arn:aws:ses:eu-west-1:123456789012:identity/example.com",
         "Condition": { "StringEquals": { "ses:FromAddress": "scanner@example.com" } }
       }
     ]
   }
   ```

   Check that the user has no other policy or group, then send a test from the device. To take the
   access away, delete the IAM user.
5. **Send through a configuration set (optional).** A configuration set carries the bounce,
   complaint and other event destinations for mail sent through SES. To assign one, add
   `X-SES-CONFIGURATION-SET: <name>` to the SMTP server's custom headers on the instance Settings
   page under SMTP, or via `PUT /api/instance/settings/smtp` as `[{"X-SES-CONFIGURATION-SET": "<name>"}]`
   under each server's `email_headers` ([send its password back masked or empty](#sending-settings-back)). The header goes
   with every message sent through that server.

   **Engagement tracking adds a third party's tracking.** When Virtual Deliverability Manager
   engagement tracking is on for the account or the configuration set, SES rewrites every link in
   the body, including the unsubscribe link, through `awstrack.me` and adds its own open pixel. The
   message is then tracked twice. To switch SES engagement tracking off for one configuration set,
   set its VDM override:

   ```sh
   aws sesv2 put-configuration-set-vdm-options --configuration-set-name <name> \
     --vdm-options 'DashboardOptions={EngagementMetrics=DISABLED}'
   ```

   This leaves the account-wide VDM setting and other senders in the account unchanged, and
   iglo.email's own open and click tracking stays on. The VDM switch does not reach event
   destinations: a configuration set whose event destination publishes Open or Click events still
   gets SES open and click tracking. So make sure none of the configuration set's event
   destinations publish those events.

   The configuration set's tracking options (`put-configuration-set-tracking-options`) set only a
   custom redirect domain and the HTTPS policy (`--https-policy`). They do not turn tracking off.
   Confirm with a test send that the links are no longer rewritten. See
   [Virtual Deliverability Manager settings](https://docs.aws.amazon.com/ses/latest/dg/vdm-settings.html)
   and the [SES metrics FAQ](https://docs.aws.amazon.com/ses/latest/DeveloperGuide/faqs-metrics.html).
6. **Set the send rate.** `messaging.max_send_rate` (the instance Settings page under Performance,
   or `PUT /api/instance/settings/messaging.max_send_rate`) is the account-wide cap in messages per second across
   all connections. Set it slightly below the maximum sending rate your SES account has. The cap is
   enforced when a send is granted and handed to SMTP. SES counts a send when it receives it, and the
   receipt includes the connection's latency. A receipt is always after its own grant; what varies is
   each send's latency, so two receipts can be closer together than their grants. A cap equal to SES's
   maximum leaves no margin for that. The code default is `14`
   (`src/settings/defaults.ts`). In the sandbox AWS allows one message per second, so set `1` there.
   `0` turns the cap off. Every email of every project (campaign, transactional and sequence) waits
   on this one schedule: transactional mail first, then marketing mail, then campaigns. With the SES
   API keys of step 8 the rate in force is the lower of this setting and the account's own, so the
   setting can stay where it is when AWS raises or lowers the account's rate.
   SES counts both the 24-hour quota and the per-second rate per recipient, not per message, so one
   message to three addresses uses three.
7. **Leave the sandbox.** A new account is in the SES sandbox: 200 messages per 24 hours, one per
   second, and mail only to verified addresses and domains or the mailbox simulator. So a test send
   made in the sandbox must go to a verified address or the mailbox simulator. Before real sends,
   follow the sandbox notice on the Account dashboard to request production access. AWS states that
   the first answer can take up to 96 hours. When it is granted, set `messaging.max_send_rate` to the
   production rate.
8. **Give the app read-only API keys (recommended).** SES SMTP credentials cannot call the SES
   API, so the account's limits need an IAM user of their own. Create one with only this policy,
   then create an access key for it:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{ "Effect": "Allow", "Action": "ses:GetAccount", "Resource": "*" }]
   }
   ```

   On the instance Settings page under Amazon SES, enter the region (the identity's, such as
   `eu-west-1`), the access key ID (`AKIA…`) and the secret, which the page then masks, and press
   **Check SES account**: it reads the account now and shows its rate, 24-hour quota, sent count,
   production access and whether sending is enabled, or AWS's error. The three keys are saved
   together or not at all; an empty secret keeps the stored one, and clearing the key ID removes
   all three. What they turn on is in
   [Sending capacity](#sending-capacity-rate-quota-guard-and-forecast). The server needs outbound
   HTTPS to `email.<region>.amazonaws.com`.

### Compatibility: signing in iglo.email

`smtp[].dkim` makes iglo.email sign messages itself. It exists for listmonk API compatibility and
is not needed with SES Easy DKIM (step 1). SES already signs every message for the verified domain,
so a key here only adds a second signature from the same domain. Do not set both. To sign here, add
`dkim` to a server. The admin UI keeps it but does not show it, so this goes through the instance
settings API, with the `instance` session of [Settings](#settings-instance-and-project). Write the
whole list of servers with `PUT /api/instance/settings/smtp`, each with its `uuid`. A password or DKIM key sent back masked or empty
[is kept](#secrets-in-the-settings).

### References

AWS documentation, checked 2026-11-08 (the last two entries checked 2026-11-13, the one on limiting who may send
2026-12-23):

- Easy DKIM: <https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html>
- Verifying identities and the three CNAME records: <https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html>
- Custom MAIL FROM domain: <https://docs.aws.amazon.com/ses/latest/dg/mail-from.html>
- SPF: <https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-spf.html>
- DMARC: <https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html>
- Limiting who may send from which address: <https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html>
- SMTP credentials: <https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html>
- SMTP endpoints (the `email-smtp.<region>` hosts): <https://docs.aws.amazon.com/general/latest/gr/ses.html>
- SMTP ports and TLS: <https://docs.aws.amazon.com/ses/latest/dg/smtp-connect.html>
- Configuration sets in email, with the `X-SES-CONFIGURATION-SET` header: <https://docs.aws.amazon.com/ses/latest/dg/using-configuration-sets-in-email.html>
- Sending quotas: <https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html>
- Moving out of the sandbox: <https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html>
- SNS topics for bounce and complaint feedback: <https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html>
- Virtual Deliverability Manager settings (engagement tracking): <https://docs.aws.amazon.com/ses/latest/dg/vdm-settings.html>
- SES metrics FAQ (open and click tracking through event destinations): <https://docs.aws.amazon.com/ses/latest/DeveloperGuide/faqs-metrics.html>

## Sending capacity: rate, quota guard and forecast

All projects send through one queue in the instance, which never starts messages faster than the
rate in force ([14-projects](design/14-projects.md) section 7, D155, D159, D161). It decides only
who starts next; each project's queued mail and campaign progress stay in its own database.

- **Order.** Transactional mail (receipts, password resets, opt-in mail, test sends) starts first
  and waits at most about 2 seconds for marketing work to start. With a slow mail server it can then still
  [wait for a free connection](#messages-that-wait-too-long-for-a-connection), and fail. Then marketing mail (marketing
  sequence steps and marketing `POST /api/tx`), then campaigns. Within marketing, and within
  campaigns, projects take turns, so one project's large campaign does not hold back another's.
- **Bounded loss.** Marketing and campaign work takes a message from its queue only for a start
  slot due within the next 2 seconds. A crash or `kill -9` therefore leaves at most twice the rate
  of messages taken but not started (200 with no cap), across all projects, plus those already
  handed to SMTP; they become `unknown` and, being marketing, are never resent. An orderly stop
  puts the not-started ones back.
- **The rate in force** is `messaging.max_send_rate`, or SES's `MaxSendRate` when the API keys are
  saved and it is lower (or the setting is `0`). The instance Settings page shows SES's rate beside
  the setting and warns while the setting is higher.

With the SES API keys ([step 8](#sending-with-amazon-ses)) the instance reads the account with
`GetAccount` at start, every 5 minutes, and every minute while the quota left is at most the larger
of 10% of the 24-hour quota and 5 minutes at the rate in force. A failed read keeps the last
values, shows their age, writes one `[instance]` attention line at once and then at most one an
hour, and never stops sending. The values are held in memory only.

- **Forecast.** One question: does the busiest 24 hours around a campaign fit the 24-hour quota?
  The window ends when the campaign would finish at the rate in force. It counts what was sent in
  the part of the window already past (the app's own sends at their times, and the account's other
  senders' share spread over the day), the app's usual non-campaign mail for the part still ahead,
  every scheduled campaign of every project that starts in the window, every running campaign's
  remaining recipients, and the campaign itself. A campaign page shows "Fits: … of … in the 24 h up
  to …" or "Over the quota by …" for a saved draft, paused or scheduled campaign at the form's send
  time, and asks for a confirmation when it is over; it never refuses. Scripts and agents ask
  `GET /api/sending/capacity` (`at`, `count`, `campaign_id`) on the project's host with
  `campaigns:get`, or the MCP tool `get_sending_capacity`. The answer holds instance totals only,
  never another project's name or campaigns.
- **Quota guard.** A forecast can still be wrong. When SES's own count leaves at most the larger of
  2% of the 24-hour quota and one minute at the rate in force (840 at 14/s), the queue stops
  starting marketing mail and campaigns: queued rows stay `queued`, running campaigns stay
  `running` with their place kept, nothing is paused, failed or retried, and transactional mail goes
  on. It writes `[instance] SES quota guard: holding marketing and campaign sends: …` once, and
  `… resuming …` once when a newer read is above the line, then everything continues by itself.
  Changing the keys ends a hold until the new keys' first read. An account with no daily limit
  never holds.
- **Without the keys** the setting alone sets the rate, and there is no forecast and no guard.
  `GET /api/sending/capacity` then answers `available: false`.

**The Sending page** (`/_/admin/instance/sending`) shows all of this at once: the rate in force and
which input sets it, the account's last read (quota, sent in 24 hours, what is left, sandbox,
whether AWS has paused sending) with its age, or "Stale" with AWS's error while reads fail, whether
the guard is holding with the line it holds at, and the forecast for the 24 hours up to now. It is
rendered when opened; reload it for newer values. A sending-enabled `false` from AWS is shown there
only: SES then refuses mail itself.

### Messages that wait too long for a connection

A message has 60 seconds from its turn in the queue to get a free connection to the mail server, and
once it has a connection it gets 60 seconds to finish sending (still bounded by the client's 30-second
inactivity cut-off). Opening a new connection outside a routine 100-message rotation requires at least
one second of wait left for setup, encryption and login. With less wait left, a message can still use
a ready connection or the replacement opened when a healthy connection rotates at its 100-message limit,
and then gets its full 60 seconds on that connection.

When a queued campaign, sequence or transactional message spends 60 seconds waiting without ever getting
a connection, **it never reached the mail server**: it goes back in the queue up to five total wait
attempts (four requeues with 1, 2, 4 and 8 seconds of backoff). Right before each retry it is rechecked
for consent and list membership (under the campaign's own opt-in rules), blocklist, deletion and
address policy, so someone who unsubscribed while waiting gets nothing. For a sequence, the next step
never overtakes a step that is still waiting. For a synchronous `POST /api/tx`, the first wait timeout
returns `200` with `status: "queued"` while the outbox finishes delivery (replaying the same
`idempotency_key` returns that row's current status without sending twice). If the mail server stays
stuck across all five wait attempts, the message ends as `failed` with its own reason,
`connection_wait_timeout`.

If the 60-second connection deadline passes *after* a message started on a connection, it ends as
`unknown`. **It may have been delivered.** It is never sent again automatically. Only its connection
closes. The next message can use a replacement, and messages on other connections and those still
waiting keep their own deadlines. The same applies if the server takes the message and then stays
silent for 30 seconds.

**A high send rate or too few connections can still saturate a slow mail server.**
In a [test with 150 readers](perf/B193b-wait-for-connection.md), the server took 1.5 seconds per message.
Even at 100 a second over 2 connections, waiting messages returned to the queue and all 150 were delivered
once with zero failed and zero unknown. If a server stays permanently overloaded or silent across all
five wait attempts, messages stop with `connection_wait_timeout` instead of looping forever.

**To avoid unnecessary wait retries,** in the instance settings raise **Max. connections** of the SMTP
server as far as your mail server allows, or lower **Maximum send rate** under Performance.

**To find failed campaign deliveries.** Until B193c adds an admin view and API endpoint, signs of
permanent failures after a campaign finishes (or pauses at `app.max_send_errors`):

- On the Campaigns page the finished campaign shows less than 100% sent. `GET /api/campaigns/<id>` has
  both numbers, `sent` and `to_send`. Skipped readers (for example someone who unsubscribed while
  waiting) are missing from `sent` too: `GET /api/campaigns/<id>/skipped` lists them.
- The project's Logs page has a line `error sending campaign message` for each final failure, without
  the reader.
- stderr has the reader's number: `[main] error sending message in campaign News: subscriber 12: proven-not-accepted at wait-timeout`
  (when the 5-attempt wait limit was reached), `proven-not-accepted at recipients`/`setup`/`local`/`not-permitted`
  for refusals or local errors, or `ambiguous at …` for an `unknown` delivery that may have been delivered.

The database has them all. On the server, as the user that runs iglo.email, with the `sqlite3` tool
(not part of iglo.email) and your own data directory, this shows who didn't get campaign 7 of the
project `main` because its message ended as `failed`, along with the reason (`connection_wait_timeout`
vs `not_accepted` / `temporary_rejection` / `not_permitted` / `render_failed`):

```sh
sqlite3 -readonly /var/lib/iglo.email/projects/main/iglo-email.db "
SELECT s.email, d.reason FROM campaign_deliveries d
JOIN subscribers s ON s.id = d.subscriber_id
WHERE d.campaign_id = 7 AND d.status = 'failed';"
```

**Use this list only to see what happened. Don't build a new list from it and send again.** The query
doesn't check consent: someone on it may have unsubscribed since, or never have confirmed.

Transactional and sequence mail that exhausts its five wait attempts ends as `failed` with
`error = "connection_wait_timeout"` on the project's **Send log** page (`/_/admin/sends`) and in
`send.failed` webhooks. `POST /api/sends/<id>/resend` sends one again within 30 days.

An email written in the inbox is **not** put back in a queue: its writer is told and can send again.
The list of conversations says "Not sent", or "Maybe not sent" for an `unknown` one, which may have
been delivered. Inside, [the message says what to do](#messages-and-what-to-do). The conversation
comes to the Inbox as unread, so you see it also after closing the app. If only some recipients were
refused, it says "Not sent to everyone". There is no push notification for these. For a message that
only waited, the reason shown is `"The mail server was too slow to take this message. It wasn't sent."`;
`"The mail server could not be reached."` is used only when the connection itself failed, and permission
refusals or unbuildable messages each show their own text.

## Amazon SES bounces

Sending through SES is ordinary SMTP (see [Sending with Amazon SES](#sending-with-amazon-ses)). SES
reports bounces and complaints through Amazon SNS, and iglo.email records and acts on them as
listmonk does, so the account's bounce and complaint rates stay low. Amazon SES is the only sending
and bounce provider (D89).

1. **An SNS topic.** In SNS, create a Standard topic in the same region, for example
   `ses-bounces`, and note its ARN. Its access policy must allow SES to publish to it (see
   [Amazon SNS notifications](https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html)).
2. **Send feedback to it.** In SES > Identities > your domain, open the Notifications tab and choose
   Edit under Feedback notifications. Set the Bounce and Complaint feedback to the topic, and tick
   "Include original email headers" under each so a bounce can be matched to the campaign (without
   them it is matched by address, and only while the instance has had a single project that never started sending 1:1 mail). With a configuration
   set, add an event destination to the topic instead; to fill the deliverability statistics, give
   it every event type but Open and Click ([SES events and deliverability](#ses-events-and-deliverability)).

   **Another domain on the same topic.** This setting belongs to one identity, so a domain you add later needs it as
   well, unless **every** SMTP server that sends for it names a configuration set that reports bounces and complaints to your topic, and
   nothing you send [brings its own](#ses-events-and-deliverability). **Look at the
   identity's Notifications tab first, and do not replace another app's topic.**

   - **It names no topic.** Look at the access policy of your topic. If the statement for `ses.amazonaws.com` has no
     `AWS:SourceArn`, change nothing in it. If it has one, make it a list that keeps every present value and adds the
     new identity, and leave the rest as it is:

     ```json
     {
       "AWS:SourceArn": [
         "arn:aws:ses:eu-west-1:123456789012:identity/news.example.com",
         "arn:aws:ses:eu-west-1:123456789012:identity/example.com"
       ]
     }
     ```

     Then set the Bounce and Complaint feedback of the identity to your topic, with the original headers.
   - **It names another app's topic.** Leave it as it is: **this guide has no way to have both.** Mail from this domain
     goes out as usual, but iglo.email does not learn about its bounces and complaints. The app then never says that an
     answer bounced, and the address is not held back next time. Only the other app gets those reports. Do not add a
     configuration set to the SMTP server for this: it would apply to the mail of other domains and projects too, and
     could count their bounces twice.
3. **Turn it on** on the instance Settings page under Bounces (bounce processing, webhooks, the
   Amazon SES switch, and the allowed topic ARNs), or with the `instance` session of
   [Settings](#settings-instance-and-project). The bounce actions stay each project's, under its
   own Settings > Bounces.

   ```sh
   for setting in bounce.enabled bounce.webhooks_enabled bounce.ses_enabled; do
     instance -X PUT -d 'true' "$BASE/api/instance/settings/$setting"
   done
   instance -X PUT -d '["arn:aws:sns:eu-west-1:123456789012:ses-bounces"]' \
     "$BASE/api/instance/settings/bounce.ses_topic_arns"
   ```

   List the topic's full ARN, or `arn:aws:sns:*:<account-id>:*` to accept every topic of your
   AWS account. **Until a topic is listed, every SES message is refused**, including the
   subscription confirmation.

4. **Subscribe the endpoint.** In SNS, create a subscription on the topic with protocol HTTPS and
   endpoint `https://news.example.com/webhooks/service/ses`, on the instance host (`--root-url`'s
   host); a project's own host answers it with 400 `Unknown service.`. SNS posts a
   `SubscriptionConfirmation`; with the switch on, iglo.email verifies it and confirms by itself,
   and the subscription shows "Confirmed". Turn the switch on first: a confirmation sent while it
   is off is refused, and SNS needs a new request (delete and recreate the subscription).
5. **Check it.** Send to SES's mailbox simulator, `bounce@simulator.amazonses.com` (hard) and
   `complaint@simulator.amazonses.com`, from a campaign or `/api/tx`. Then open Bounces: rows
   appear with source `ses`, and the subscriber is acted on at the thresholds you set. If nothing
   appears, check in SNS that the subscription is confirmed and read its delivery logs, where a
   refused message shows as a 400 response; the endpoint does not say why it refused.

The server needs outbound HTTPS to `sns.<region>.amazonaws.com` to fetch the signing certificate
and to confirm subscriptions, and its clock must be right (a message more than 24 hours old, or
15 minutes ahead, is refused). The endpoint accepts bodies up to 256 KiB. SNS delivers at least
once; a repeated message is recorded once.

**One topic for the whole account.** The topic, its subscription and the allowed ARNs belong to the
instance, and every project's bounces arrive through them: do not create a topic per project. With
one project that has never started sending 1:1 mail, every notice goes to it, matched by its recipient address when its Message-ID names
nothing. Once a project has started its first 1:1 send, even one that failed, or the instance has served a second project, even if it was deleted since, the rules for
several projects apply for good (deleting the only project and creating another counts too), so a late bounce of a deleted project's mail never acts on the
subscriber of the same address in a project that is left. With several, a notice goes to the one
project whose own sends, campaign deliveries or test sends the IDs in its Message-ID name. The Message-ID's domain
decides nothing: a hostname can move to another project, and a campaign test's Message-ID can be
chosen, so a late bounce follows the project that sent the message. A notice that names no project,
or more than one, is answered 200 so SNS does not retry it, is recorded nowhere, and writes
`[instance] An SES notice matched no project` to stderr. So with several projects keep "Include
original email headers" on: without the headers there is no Message-ID (SES's common headers name
it when the full list is truncated), and a notice is never matched to a project by its recipient
address, because the same address can be a subscriber in two projects.

Amazon signs every SNS message with the same certificates, whoever's topic it comes from, so a
valid signature only proves the message passed through SNS. Any AWS account could create a topic,
subscribe your public endpoint and publish a bounce for any address. That is why the allowed
topic ARNs are required (unlike listmonk, which believes any signed message): a message from a topic
that is not listed is refused with 400, a confirmation is not fetched and nothing is recorded. At most
50 recipients of a message are recorded, which is SES's own limit.

## Address validation

B186 ([D206](design/09-decisions.md#d206-address-validation-one-policy-for-every-project-instance-wide-rules-b186-owner-request-2026-12-13)). One check that every app calls instead of its own copy, and that every project applies to its own sends and new subscribers.

- **Turn it on** on the instance Settings page (the Address validation card, instance key `validation.enabled`). It is off on a new and an upgraded instance. Off, only the syntax, the address rules and each project's `privacy.domain_*` lists apply. On, the instance also:
  - fetches `validation.disposable_lists` (the seven lists of the owner's earlier code by default) at once and then every hour, all together. The server needs outbound HTTPS to them. A list that fails keeps its last good domains, is tried again after 10 minutes and writes one attention line (`Disposable list <url> failed: …`) in the instance log; the others still apply.
  - refuses an address that hard-bounced or complained in any project (a bounce row of a subscriber with that address, or of a send to it).
  - looks the domain up in DNS (MX, else A or AAAA) through `validation.dns_servers` (1.1.1.1 and 8.8.8.8 by default; outbound UDP/TCP 53 to them) for `POST /api/validate`, a subscriber created or readdressed through the API, and the public subscription form. A resolver that times out or fails counts as a pass, and no caller waits more than 10 s for one answer. Sends and imports never wait for DNS.
- **Known providers** (`validation.known_providers`) skip the disposable and DNS checks, and so do their subdomains: listing `gmail.com` also trusts `mail.gmail.com`. List only domains whose every subdomain you trust.
- **An address literal** (`someone@[192.0.2.10]`, which the syntax accepts for IPv4 as listmonk does) is not looked up in DNS: it names its mail host. The rules, lists and history still apply. An IPv6 literal (`[IPv6:…]`) is not a valid address.
- **Address rules** (Subscribers → Address rules in any project, or `/api/address-rules`) block or allow one address, or a domain with all its subdomains, for every project. To let a person who once hard-bounced receive mail again, delete their bounces in the project that recorded them, or add an `allow` rule for the address.
- **What a refused address does:** a send is `skipped` with `skip_reason` `address_rejected:<reason>` (a campaign's skipped list shows the same reason); an API create answers `400 The e-mail address is not accepted (<reason>).` (one with status `blocklisted` is not checked); an import skips the line and names the reason in its log (a blocklist import is not checked: it records every line); the public form answers 400 with its usual "invalid e-mail" message, except for an address blocked by an address rule, which gets the answer any other address at its domain would get: the usual success when the domain passes (nothing is stored), "invalid e-mail" when the domain itself is refused. So the form does not tell a visitor whom you blocked. Test sends of campaigns and steps are not checked.
- **Correcting a bounced address:** a bounce of a transactional or sequence send stays with the address it went to. A campaign bounce stays with the subscriber, so once you correct the subscriber's address the new one still counts as hard-bounced. Delete that subscriber's bounces (`DELETE /api/bounces/:id`, or the Bounces tab), or add an allow rule for the new address.
- **Permissions:** `addresses:validate` for `/api/validate`, `address_rules:get` and `address_rules:manage` for the rules. A project's API user with `address_rules:manage` changes what every project sends.

## SES events and deliverability

With a configuration set's event destination, SES reports every message's life to the same SNS
topic and endpoint as the bounces: sent, delayed, delivered, bounced, complained, rejected, failed
to render, and an unsubscribe through SES's own subscription management. iglo.email keeps one row
per SES message in the project that sent it, with each event on its timeline, and answers the
statistics through the API and MCP (`/api/deliverability/*`, the `bounces:get` permission, [D207](design/09-decisions.md#d207-ses-events-make-the-deliverability-statistics-b191-2026-12-13)).
Bounces and complaints are still recorded and acted on as in [Amazon SES bounces](#amazon-ses-bounces).

**What to set up in AWS** (one time, in the identity's region; this changes the AWS account, so the
owner does it). **These steps are for an instance whose sending domains all report to iglo.email's own topic, or to
none.** Keep the order: the identity's own feedback goes off last, and only if you are sure.

1. **The topic and the endpoint** of [Amazon SES bounces](#amazon-ses-bounces), steps 1, 3 and 4.
   The same topic and subscription carry every event type; do not create a second one.
2. **A configuration set** (SES > Configuration sets > Create set), for example `iglo-email`.
3. **Let the set publish to the topic.** Look at the topic's access policy. If the statement for `ses.amazonaws.com` has an
   `AWS:SourceArn`, add the set to it, for example `arn:aws:ses:eu-west-1:123456789012:configuration-set/iglo-email`, and keep every
   present value: the identities still need theirs. Without an `AWS:SourceArn`, change nothing.
4. **An event destination** on the set (Event destinations > Add destination): destination type Amazon
   SNS, the topic of step 1, and the event types Sends, Deliveries, Hard bounces, Complaints,
   Rejects, Delivery delays, Rendering failures and Subscriptions. **Leave Opens and Clicks off**:
   they turn on SES's own link rewriting and pixel ([step 5 of Sending with Amazon SES](#sending-with-amazon-ses)),
   and iglo.email counts opens and clicks with its own tracking anyway. With the CLI:

   ```sh
   aws sesv2 create-configuration-set --configuration-set-name iglo-email
   aws sesv2 create-configuration-set-event-destination --configuration-set-name iglo-email \
     --event-destination-name iglo-email-events --event-destination '{"Enabled":true,
       "MatchingEventTypes":["SEND","DELIVERY","BOUNCE","COMPLAINT","REJECT","DELIVERY_DELAY",
       "RENDERING_FAILURE","SUBSCRIPTION"],
       "SnsDestination":{"TopicArn":"arn:aws:sns:eu-west-1:123456789012:ses-bounces"}}'
   ```

5. **Send through it**: add `X-SES-CONFIGURATION-SET: iglo-email` to the custom headers of **every** SMTP server that sends for
   these domains in this region ([Sending with Amazon SES](#sending-with-amazon-ses), step 5). Mail sent without the
   header produces only the identity's bounce and complaint notifications. A campaign or a `POST /api/tx` request that brings its own
   `X-SES-CONFIGURATION-SET` header uses that set instead.
6. **Check it**, through each of these servers. If the identity's own feedback reports to iglo.email too, first make sure that "Include original
   email headers" is on for it. Then send to `success@simulator.amazonses.com`, `bounce@simulator.amazonses.com` and
   `complaint@simulator.amazonses.com` with `POST /api/tx` and `"subscriber_mode": "external"`. That keeps the test apart from any subscriber with
   that address, for whom Bounces stops adding rows at the count set in the project's bounce actions, by default after one.
   - **Success:** find the message in `GET /api/deliverability/messages` and open `GET /api/deliverability/messages/<id>`. Its events must include
     both `Send` and `Delivery`.
   - **Bounce and complaint:** count the new rows that each message adds in **Bounces**. Give a second report a few minutes to arrive.

     | What reports to iglo.email | Right result for each of the two |
     |---|---|
     | Only the configuration set | One new row. There is no identity feedback to turn off, so step 7 is not for you |
     | The set and the identity's own feedback, with original headers | Two new rows. With only one, a report is missing: leave step 7 out |

   For another test use a new label, such as `bounce+2@simulator.amazonses.com`, because an address that bounced may be held back. If you can't
   tell which server a test went through, it doesn't count for that server.
7. **Turn off the identity's own feedback notifications** (Identities > your domain > Notifications) only when all of this is true:
   - Step 6 passed through every SMTP server that sends for this identity in this region, and each has the header.
   - No campaign and no program that calls `POST /api/tx` sets its own `X-SES-CONFIGURATION-SET` header.
   - Nothing outside iglo.email relies on these notifications.

   **If you are not sure, leave them on.** While both ways report here, SES sends each bounce and complaint twice, as two SNS messages. Bounces
   counts both when each can be matched, as with original headers, which reaches a subscriber's bounce threshold sooner. But none is lost. The deliverability statistics count a
   message's bounce once either way.

**What is counted.**

- **Sent, delivered, bounced (hard or soft), complained, rejected, delayed, failed** come from SES's
  events, one status per message that only moves forward (a complaint after a delivery leaves the
  message `complained`). A soft bounce is a transient bounce; SES's `5.4.4` transient bounce is hard,
  as it is for bounce actions.
- **Opened and clicked come from iglo.email's own tracking** (the pixel and the redirect), for
  transactional mail and sequence steps always, and for campaigns only with
  `privacy.individual_tracking` on, because an anonymous view names no message. SES Open and Click
  events, if a destination publishes them anyway, appear on the message's timeline and are counted
  nowhere, and with `privacy.disable_tracking` they are dropped. An open that arrives before SES's
  first event for the message (within a second or so of sending) is not counted on the message.
- **Estimated cost** is sent × `ses.cost_per_1000` / 1000 (default $0.10 per 1,000), SES's outbound
  price without attachments or dedicated IPs.
- **Reputation** is the hard-bounce rate (hard bounces / sent) and the complaint rate (complaints /
  sent) over the last 7 days, the level AWS reviews at: **review** at 5% and 0.1%, **possible
  pause** at 10% and 0.5%. Below 100 messages a rate is shown but its level stays `ok`. The account
  reputation adds up every project, as SES does.
- Messages SES reports that no project sent (another application on the same topic) are answered
  `200` and recorded nowhere.

**Settings** (instance, on the instance Settings page or `/api/instance/settings`):

| Key | Default | Meaning |
|---|---|---|
| `ses.cost_per_1000` | `0.1` | Dollars per 1,000 messages for the estimate, 0 to 1000 |
| `ses.warning_bounce_rate` | `4` | Hard-bounce rate in percent that raises a warning, 0.01 to 100 |
| `ses.warning_complaint_rate` | `0.08` | Complaint rate in percent that raises a warning, 0.001 to 100 |
| `ses.events_stale_hours` | `24` | Hours without an event before the feed counts as stale, 1 to 720 |
| `ses.events_retention_days` | `90` | Days a message and its events are kept, 1 to 400 |

**Warning webhook.** When a project's 7-day hard-bounce or complaint rate reaches its warning
threshold (with at least 100 messages sent), the project queues a signed `reputation.warning`
webhook ([Outbound webhooks](#outbound-webhooks)) once. It fires again only after the rate has gone
back under the threshold and crossed it again. The payload's `reputation` has `metric` (`bounce` or
`complaint`), `rate`, `count`, `sent`, the three thresholds, `level` and the window's `from` and `to`.
Subscribe a webhook to `reputation.warning` in each project that should alert.

**Ingestion health.** `GET /api/deliverability/ingestion` answers the time of the last event and
whether the feed is stale. `/health` stays `200` with `{"data":true}` and adds a header,
`X-Iglo-Email-Ses-Events`: `none` before any event, `fresh <time>` or `stale <time>` (the latest
project's last event). A monitor can alert on `stale` without failing the health check: a quiet
night of sending is not an outage.

**Retention and privacy.** Messages and their events are deleted `ses.events_retention_days` after
the message was sent, by the retention loop ([Retention](#retention)). Deleting a subscriber
deletes the messages to their address. Event details keep the provider's diagnostic text with any
email address replaced by `[address]`; the IP address of an open, a click or a complaint is never kept.

**CSV export.** `GET /api/deliverability/export` takes the message log's filters and streams up to
1,000,000 rows as CSV. A cell that a spreadsheet would read as a formula starts with `'`.

## Inbox: receiving mail and 1:1 email

The inbox lets each project receive mail at its own addresses and answer it from an app in the
browser or on a phone ([16-inbox](design/16-inbox.md), D208, D209). It is **off until you set it
up**: a new or upgraded instance receives nothing, and campaigns, sequences and transactional mail
work the same with or without it.

**What it does.** Amazon SES receives a message, scans it, writes it to a private S3 bucket and
sends a notice through SNS. iglo.email fetches the message, stores it in the project's data
directory, notifies your devices and deletes the S3 copy. You read, search, answer and write in one
app for every project. You can copy old mail in from another provider over IMAP or
[import selected original messages](#import-one-eml-file).

**What it does not do.** There is no IMAP or SMTP server for Outlook, Apple Mail or other mail
apps, no calendar, contacts app or file storage, no rules or labels, and no continuous sync with
another mailbox. The app is for the instance admin only: a project user without that account has
the API, not the app.

The examples use one set of names. Replace each of them everywhere:

| Example | What it is |
|---|---|
| `news.example.com` | The instance host: the root URL's host |
| `example.com` | The domain whose mail you want to receive |
| `trial.example.com` | A subdomain used only for the trial |
| `us-east-1` | The AWS region that receives the mail |
| `111122223333` | Your AWS account ID |
| `example-inbound-mail` | The S3 bucket |
| `inbound/` | The object key prefix in the bucket |
| `iglo-email-inbox` | The SNS topic, the receipt rule and the IAM user |
| `inbound-mail` | The receipt rule set |

Do the steps in this order. Each part must be ready before the one that sends mail to it, so no mail
is lost on the way:

1. The bucket, topic and access key (step 3), then the settings and mailboxes (step 4). iglo.email
   refuses a topic that is not in its settings.
2. The subscription, then the receipt rule (step 5). SES can store mail only once the bucket allows it.
3. A trial on a subdomain (step 6), then the old mail (step 7).
4. The nightly backup with a copy off the server (step 7), before any real mail depends on this one.
5. The real domain's MX record, last. Until then all its mail goes to the old host.

Every change has one way back: see [the list to approve](#every-change-in-order). Use it as soon as something
looks wrong, then find the cause.

### Every change, in order

Everything the setup and the move change in AWS, in DNS, at the old host and in iglo.email. Whoever owns the accounts
can approve it line by line before anyone starts. "Only if" lines do not apply to everyone.

**After line 28, the switch, leave the earlier lines alone.** Go back with that line only, and before it undo whichever
of lines 31 and 32 you have done. Some senders still use SES then, and without the earlier lines their mail would
bounce or be deleted. [Roll back](#7-move-the-real-domain) says when you may undo them too.

Undo from the last line you did to the first, and only the lines you want to be rid of. The one exception: **lines 8 to 14
stay as they are after you undo line 16, until all of [Turning it off](#messages-and-what-to-do), points 4 and 5, is true.**
SES can store a message for up to 36 hours after it accepted it. Then undo line 13 first. **Never restore a backup to
undo a move:** that erases everything that happened since, in every project.

| # | Where | Change | Purpose | Way back |
|---|---|---|---|---|
| 1 | Server | Upgrade to a release with the inbox. Let the SNS path in, and HTTPS and port 993 out (step 1) | The inbox needs them | Keep the new release: it works the same without the inbox. Close only the ways you opened for it |
| 2 | AWS, DNS | Only if `example.com` is not verified in the region you send from: create the identity and add its three DKIM CNAME records (step 1) | SES accepts and signs mail from this domain | Leave it: it changes nothing for the old host. Delete it only if nothing sends or receives with this domain |
| 3 | AWS, DNS | Only if that identity has no custom MAIL FROM domain: set `bounce.example.com` and add its MX and TXT records (step 1) | Answers pass SPF for your domain | Leave it. Or remove the setting first, then the two records |
| 4 | AWS | Only if bounces of `example.com` do not reach your bounce topic yet, and the identity names no other app's topic: allow the identity in the topic's policy, then set the topic as the identity's bounce and complaint feedback. If it names another app's topic, change nothing ([what that means](#amazon-ses-bounces), point 2) | iglo.email learns which answers bounced | Remove the feedback setting you added, then the entry in the policy |
| 5 | DNS | Only if there is no DMARC record: add the TXT record `_dmarc.example.com` with `p=none` (step 1) | Shows who sends as you | Remove the record you added |
| 6 | AWS, DNS | Only if you send from another region than the one that receives, and the identity is missing there: create it in `us-east-1` too and add its three DKIM CNAME records (step 1) | SES receives only for a verified domain | Delete the identity in `us-east-1`, never the one you send with, and its own three records |
| 7 | AWS | Only if the account is in the SES sandbox in the region you send from: ask for production access (step 1) | Answers can go to anyone | None needed |
| 8 | AWS | Create the private bucket `example-inbound-mail` (step 3) | Holds each message until it is stored here | Once line 13 is undone and you need no original from it: empty and delete it |
| 9 | AWS | Lifecycle rule: delete objects under `inbound/` after 60 days (step 3) | Nothing stays forever | Delete the rule |
| 10 | AWS | Bucket policy: only your receipt rule may write, only under `inbound/` (step 3) | SES can store mail | Once line 13 is undone: remove the policy |
| 11 | AWS | Create the SNS topic `iglo-email-inbox`; its policy lets only your receipt rule publish (step 3) | Tells iglo.email about new mail | Once line 13 is undone: delete the topic |
| 12 | AWS | Create the IAM user `iglo-email-inbox` with one access key. It may list the bucket, and read and delete under `inbound/` (step 3) | iglo.email fetches mail and cleans up | Once line 13 is undone: deactivate the key, then delete the user |
| 13 | iglo.email | Fill in the Inbox settings and turn receiving on; add the trial mailbox (step 4) | The instance accepts the topic | After line 16 and the wait above this table: turn `inbox.enabled` off. That also closes the app; its mail stays stored |
| 14 | AWS | HTTPS subscription of the topic to `https://news.example.com/webhooks/service/ses/inbound`, with its own retry policy (step 5) | Delivers the notices, and retries for about an hour | Once line 13 is undone: delete the subscription |
| 15 | AWS | Only if an older rule matches your two domains, or an IP filter is in the way: its owner narrows it (step 5) | It could bounce or stop your mail | Put back the conditions and filters you wrote down |
| 16 | AWS | Create the receipt rule `iglo-email-inbox` for `trial.example.com` in the active rule set. Only if no set is active: create `inbound-mail` and activate it (step 5) | SES accepts the trial's mail | Disable **your** rule. Never deactivate a set that has other rules |
| 17 | DNS | Add `trial.example.com MX 10 inbound-smtp.us-east-1.amazonaws.com`, TTL 300 (step 6) | A trial without risk to the real domain | Remove the record |
| 18 | DNS and the policy's web server | Only with MTA-STS: take over the policy if the old host runs it, name both mail hosts in the file, set `mode: testing`, then change the `id` in the TXT record (step 7) | Senders accept the new host. Until line 31, they no longer insist on encryption | Put back the old file and records, then set another new `id` |
| 19 | DNS | Only with MTA-STS, and only if the record is missing: add the TXT record `_smtp._tls.example.com` (step 7) | Other providers report failed encryption | Remove the record |
| 20 | DNS | Lower the TTL of the present `example.com` MX records to 300 (step 7) | Going back takes minutes, not hours | Set the old TTL |
| 21 | iglo.email | Add the real mailboxes and their other addresses (step 7) | Mail finds its mailbox | Leave them: deleting a mailbox deletes its mail for good |
| 22 | Old host or elsewhere | For every group, forward and mailbox of other people: give its readers a new address, copy their old mail there and tell their senders (step 7) | Only you can read mail to the old address after the switch | Go on using the old address |
| 23 | Old host or elsewhere, AWS | Only if devices or programs send through the old host: give each one an IAM user with SES SMTP credentials that may send only from its own address ([how](#sending-with-amazon-ses), point 4), or another sender | They could not send once the old account is closed | Until line 33: put back their old settings, then delete those IAM users |
| 24 | AWS | Add the recipient `example.com` to your receipt rule (step 7) | SES accepts the real domain's mail | Remove that recipient |
| 25 | Old host | Turn on IMAP for each mailbox and all its folders, and create an app password. Google may first ask for 2-Step Verification. Move mail worth keeping out of spam and trash (steps 7 and 8) | The import can read all the old mail | Revoke the passwords and put back the old IMAP settings |
| 26 | iglo.email | Create a role with only `inbox:get` and `inbox:manage`, and an API user with that role only for the import (step 7) | The import command may add mail | Disable the user |
| 27 | Server | Only if it does not run yet: the [nightly backup](#nightly-schedule), with a copy that leaves the server and a message to a person when it fails (step 7) | Once mail comes here, a disk failure loses what no other copy has. Sent mail is never in S3 | Leave it: nothing here depends on turning it off |
| 28 | DNS | **The switch:** replace all `example.com` MX records with `10 inbound-smtp.us-east-1.amazonaws.com`, TTL 300 (step 7) | New mail comes here | Until line 33: put the old MX records back with TTL 300. See [Roll back](#7-move-the-real-domain) |
| 29 | Old host, iglo.email | After the last import: revoke the app passwords and disable the import's API user (step 7) | Its token could read and delete mail | Create new ones |
| 30 | DNS, AWS | Remove the trial's MX record, then the recipient `trial.example.com` (step 7) | The trial is over | Add the recipient again, then the MX record |
| 31 | DNS and the policy's web server | Only with MTA-STS: take the old host out of the policy file, go back to `mode: enforce` if your TLS reports are clean, then change the `id` (step 7) | The policy fits the new host | Put back the file with both hosts and `mode: testing`, then change the `id` |
| 32 | DNS | Remove the old host's `include:` from SPF and its DKIM records, and raise the MX TTL (step 7) | The old host can no longer send as you | Put the old host's values back, and keep any `include:` added since |
| 33 | Old host | Close the old account (step 7) | Ends the cost | **None.** Its mail is deleted, and you can no longer go back to it |
| 34 | iglo.email | After a few good weeks: set the days to keep to `0` ([why](#originals-in-s3-for-the-first-weeks)) | Delivered mail no longer stays in S3 | Set `30` again. It covers new mail only |

Not changed at any point, except as line 4 says: an identity, DKIM, MAIL FROM or DMARC record that exists already, a
configuration set, the bounce topic and its subscription, and the credentials that send. Setting up SES for the first
time is not in the list: see [Sending with Amazon SES](#sending-with-amazon-ses) and
[Amazon SES bounces](#amazon-ses-bounces).

### 1. Before you start

1. Take and verify a [backup](#backups), then [upgrade](#upgrades) to a release with the inbox. That backup is a way
   back only if the upgrade itself fails, in the first moments, before anything new has arrived. Later it would erase
   received and sent mail, new subscribers, unsubscribes and the record of what campaigns have already sent.
2. Check that the instance host is reachable from the internet over HTTPS with a valid certificate.
   SNS posts to `https://news.example.com/webhooks/service/ses/inbound`. If a login wall or an IP
   allow list sits in front of the server, let that path through.
3. Allow outbound HTTPS from the server to `sns.us-east-1.amazonaws.com`,
   `s3.us-east-1.amazonaws.com` and, for notifications, the push services of the browsers you use.
   An import also needs port 993 to the old mail server. The server's clock must be right. Give it at least 2 GB of
   memory: hostile or very large mail can take up to about 1.7 GB for a moment ([design](design/16-inbox.md#9-showing-email-safely)).
4. Set up sending with SES if you have not ([Sending with Amazon SES](#sending-with-amazon-ses)), but
   do the check of point 6 first: keep what is there already. Set up its
   [bounces](#amazon-ses-bounces). Answers go out through the same SMTP server. An account in the SES
   sandbox can send only to verified recipients, so leave the sandbox before you move a real domain.
5. Choose the region. SES receives mail only in some regions: `us-east-1` is one, and AWS keeps
   [the list](https://docs.aws.amazon.com/general/latest/gr/ses.html#ses_inbound_endpoints). Use your
   sending region if it is on the list. The bucket, the topic and the rule must all be in the
   receiving region.

**Then look at what is there now, and change nothing yet.** Write the answers down: later steps need them,
and so does a way back.

6. **The domain in SES.** Open Identities in the region you send from, and in the receiving region if that is another
   one. Look for `example.com` itself. A verified `news.example.com` does not cover it, but a verified `example.com`
   covers its subdomains, the trial one too.

   | What you find | What it needs |
   |---|---|
   | Verified in both regions, and its custom MAIL FROM domain is successful | Nothing for the identity. Check the bounces and DMARC below |
   | Not verified in the region you send from, for example because its mail goes out through the old host | Line 2: step 1 of [Sending with Amazon SES](#sending-with-amazon-ses) |
   | No custom MAIL FROM domain there | Line 3: step 2 of the same section, with a subdomain that nothing else uses |
   | The SMTP server in iglo.email has no `X-SES-CONFIGURATION-SET` header, or that set reports no bounces; and the Notifications tab of `example.com` names no topic for bounces and complaints | Line 4: [another domain on the same topic](#amazon-ses-bounces), point 2. If it names another app's topic, read there what that means |
   | `dig +short TXT _dmarc.example.com` prints nothing | Line 5: step 3 of the same section. If it prints a record, keep it and add none |
   | Not verified in the receiving region, which is another one | Line 6: create the identity there too. It has three DKIM records of its own |

   These lines change nothing for the old host. Make them when they are approved, and go on
   to step 3 only when the identity is "Verified". That can take up to 72 hours.
7. **The receipt rules.** In SES, in the receiving region, open Email receiving. On the Receipt rule sets tab,
   note the name of the active set, if there is one. Open it and note its rules in order: the recipient
   conditions and every action. **Mark every rule that matches `example.com`, `trial.example.com` or an address in
   them.** A rule without conditions matches every verified domain in the account. Look at the IP address filters
   too: a block there refuses mail before any rule runs. If you marked a rule or found such a filter, read step 5,
   point 3 now, because the answer can be another region.

   If your company has other AWS accounts that use SES, ask whether one of them receives mail for these domains. Its
   rules would run as well, and could bounce mail that yours accepts.
8. **The DNS records.** Save the present answers, with their TTL:

   ```sh
   dig MX example.com
   dig TXT example.com
   dig TXT _dmarc.example.com
   dig TXT _mta-sts.example.com
   curl -sS https://mta-sts.example.com/.well-known/mta-sts.txt
   ```

   Copy the old host's DKIM records from your DNS provider as well. If the `_mta-sts` record or the
   file exists, the domain uses **MTA-STS**: it tells senders which mail servers they may use. Senders that
   enforce it refuse a new server that is not on that list. Step 7 deals with it.
9. **Every address at the old host, and who reads it.** In its admin console, list the mailboxes, aliases,
   catch-all, groups, shared mailboxes, forwards and automatic replies, and the devices or programs that
   send or read mail there. Compare each one with this table:

   | At the old host | Here |
   |---|---|
   | A mailbox that you, the instance admin, read | A mailbox |
   | An alias of it | One of the mailbox's **Other addresses** |
   | A catch-all | The catch-all switch of one mailbox |
   | A mailbox that someone else reads | **Nothing.** Only the instance admin can open the app |
   | A group or shared mailbox for several people | **Nothing.** A mailbox here takes the mail, but the others no longer get it |
   | A forward to another address | **Nothing.** iglo.email does not forward by itself |
   | An automatic reply, such as a vacation notice | Does not exist here and is lost. That need not stop the move |
   | A device or program that sends through the old host, such as a printer or a website form | SES SMTP credentials of its own that may send only from its address ([how](#sending-with-amazon-ses), point 4), or another sender if it cannot use TLS |
   | A program that reads mail over IMAP | The [API](#api-access-to-the-inbox), if you can change the program |

   An MX record moves the whole domain, not single addresses. So after the switch, mail to a **Nothing** address can
   reach only you. Its readers need a **new** address, for example on another domain that stays with a mail host. If
   one of these addresses must go on working for them as it is, leave the domain at the old host.

### 2. Which parts are new on an instance that already sends

If this instance already sends through SES, it has a domain identity, an SMTP or IAM user, perhaps a
configuration set, and an SNS topic for bounces. Leave all of it as it is. A fresh instance has the
same split.

| Part | For the inbox |
|---|---|
| Domain identity, Easy DKIM, MAIL FROM, DMARC | Reused, unchanged, if `example.com` itself has them (step 1, point 6) |
| SMTP server and its credentials in iglo.email | Reused: answers go out through it |
| Configuration set and its event destination | Reused: if the SMTP server names the set, bounces of your answers arrive through it |
| Bounce topic, its policy and its subscription to `/webhooks/service/ses` | Reused for bounces only. A domain that is new to SES may have to be added to its policy (line 4). Do not subscribe it to the inbound route, and do not use it in the receipt rule |
| S3 bucket | **New.** Never the bucket that holds uploads or backups |
| SNS topic | **New**, with its own subscription to `/webhooks/service/ses/inbound` |
| IAM user and access key | **New.** Do not add S3 permissions to the user that sends or reads the SES quota |
| Receipt rule set | New only if the account has no active one (step 5) |

**Do not touch these, except as line 4 of the list says, or sending can break:** an existing identity and its DKIM records, the MX and TXT
records of the MAIL FROM subdomain (`bounce.example.com`; that MX is not the one you change later),
the configuration set, the `X-SES-CONFIGURATION-SET` header, the settings `bounce.ses_topic_arns`,
`smtp` and `ses.*`, and any receipt rule you did not make.

Two things do change once a project has started its first 1:1 send, even one that failed:

- A bounce notice counts against a subscriber only when it names a message that iglo.email sent to
  that subscriber. It is never matched by address alone. Keep "Include original email headers" on
  ([Amazon SES bounces](#amazon-ses-bounces), step 2), because the notice needs the Message-ID.
- Your answers use the same SES quota and send rate as everything else.

Send newsletters from a subdomain, such as `news.example.com`, so that a bad campaign does not hurt
the delivery of your everyday mail.

### 3. AWS: bucket, topic and access key

Work in the AWS console, in the receiving region.

1. **Create the bucket.** In S3, create a general purpose bucket, `example-inbound-mail`, only for
   this. Keep Block all public access on and ACLs disabled. Leave **Bucket Versioning off**: in a
   versioned bucket a deleted message stays as an old version. Leave default encryption at **SSE-S3**,
   not KMS. Do not set a default Object Lock retention, which SES does not support.
2. **Add a lifecycle rule** on the bucket's Management tab: limit it to the prefix `inbound/`, choose
   "Expire current versions of objects" and enter **60 days**. This is only a safety net:
   iglo.email deletes the messages itself. The days count from the moment SES stored the message, and
   the rule also deletes a message that is still waiting. So an outage or an unknown address must be
   dealt with inside 60 days. **Check connection** cannot see this rule, so look at it once more yourself.
3. **Let SES write to it.** On the Permissions tab, set this bucket policy. The rule set and the rule
   do not exist yet; you create them with exactly these names in step 5. If you found an active rule
   set in step 1, put its name in place of `inbound-mail`, here and in the topic policy.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "AllowSESPuts",
         "Effect": "Allow",
         "Principal": { "Service": "ses.amazonaws.com" },
         "Action": "s3:PutObject",
         "Resource": "arn:aws:s3:::example-inbound-mail/inbound/*",
         "Condition": {
           "StringEquals": {
             "AWS:SourceAccount": "111122223333",
             "AWS:SourceArn": "arn:aws:ses:us-east-1:111122223333:receipt-rule-set/inbound-mail:receipt-rule/iglo-email-inbox"
           }
         }
       }
     ]
   }
   ```

4. **Create the topic.** In SNS, create a **Standard** topic named `iglo-email-inbox`, without
   encryption, and note its ARN. Set this as its access policy, in place of the whole default one:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "AllowSESPublish",
         "Effect": "Allow",
         "Principal": { "Service": "ses.amazonaws.com" },
         "Action": "sns:Publish",
         "Resource": "arn:aws:sns:us-east-1:111122223333:iglo-email-inbox",
         "Condition": {
           "StringEquals": {
             "AWS:SourceAccount": "111122223333",
             "AWS:SourceArn": "arn:aws:ses:us-east-1:111122223333:receipt-rule-set/inbound-mail:receipt-rule/iglo-email-inbox"
           }
         }
       }
     ]
   }
   ```

5. **Create the IAM user** `iglo-email-inbox`, without console access, with only this policy. Then
   create an access key for it and keep both parts for step 4.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "ListInboundMail",
         "Effect": "Allow",
         "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::example-inbound-mail"
       },
       {
         "Sid": "ReadAndDeleteInboundMail",
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:DeleteObject"],
         "Resource": "arn:aws:s3:::example-inbound-mail/inbound/*"
       }
     ]
   }
   ```

   These three are everything iglo.email asks of S3. **Check connection** lists the prefix and reads
   one object, so it needs no more. iglo.email never writes to the bucket. Do not limit
   `s3:ListBucket` to the prefix: S3 reports a missing message as missing (`404`) only to a user who
   may list the bucket, and as forbidden (`403`) otherwise
   ([GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)), and a request for
   one message carries no prefix to compare.

### 4. iglo.email: settings and mailboxes

Do this before you subscribe the topic, because a confirmation from an unlisted topic is refused.

1. Open the instance Settings page, `https://news.example.com/_/admin/instance/settings`, and its
   **Inbox** tab. These settings belong to the instance; every project shares them, and a project has
   no inbox settings of its own.

   | Field | Key | Value |
   |---|---|---|
   | Receive mail through Amazon SES | `inbox.enabled` | On |
   | SNS topic ARNs | `inbox.ses_topic_arns` | `arn:aws:sns:us-east-1:111122223333:iglo-email-inbox` |
   | Bucket name | `inbox.s3_bucket` | `example-inbound-mail` |
   | Object key prefix | `inbox.s3_prefix` | `inbound/`, which is already filled in. It must end in `/` and not start with one |
   | Days to keep delivered mail in S3 | `inbox.s3_keep_days` | `30` for the first weeks, `0` later ([why](#originals-in-s3-for-the-first-weeks)) |
   | Bucket region | `inbox.s3_region` | `us-east-1` |
   | Access key ID | `inbox.s3_access_key` | The new user's key ID, starting with `AKIA` |
   | Secret access key | `inbox.s3_secret_key` | Its secret, shown masked afterwards |

   The prefix must be the same, letter for letter, as in the policies above and the rule below. Do
   not keep anything else under it: iglo.email treats what it finds there as mail and deletes it in
   the end.
2. **Save**, then press **Check connection**. It tests the saved values. No mail is waiting
   yet, so the right answer now is "S3 listed the prefix but found no mail to test read access. If it
   looks empty, check the prefix (for example inbound/)." The other answers are under [Messages and what to do](#messages-and-what-to-do).
3. Open the app at `https://news.example.com/_/inbox` and sign in with the instance admin account.
   Under **Settings > Mailboxes**, choose **Add mailbox** beside the project the address belongs to.
   Enter `hello@trial.example.com` under **Address** and press **Add mailbox**.

   - **Your name** is the sender name people see.
   - **Other addresses** are aliases: mail to them arrives in this mailbox, and you can send from them.
   - **Also take mail to every other address at …** makes the mailbox the catch-all for its domain. Without
     one, mail to an address you did not add waits until you decide about it.
   - `hello+shop@…` reaches `hello@…` by itself.
   - One address belongs to one project only. A mailbox's address cannot be changed later: add a new
     mailbox instead.
   - **Deleting a mailbox deletes all its conversations for good**, also those of its other addresses.
   - When an address goes to another mailbox or project, mail that still waits for it waits for [your decision](#10-every-day), with
     **[one exception](#mail-for-an-address-that-changed-hands)** that you should know before you move one. An address that nobody had before
     usually gets its waiting mail by itself.

#### Owner sending from an unassigned domain

In a verified shared Inbox, sending from an unassigned domain is off by default.
An instance administrator can enable an exact address in **Instance Settings →
Inbox → Send from unassigned domains**. Enter one address per line. The equivalent
instance-session request is `PUT /api/instance/settings/inbox.owner_senders` with
a JSON array such as `["support@example.org"]`. Send `[]` to revoke all entries.
Wildcards and display names are refused. Each address must also be a current
mailbox primary or alias when used. Verify the identity in SES before using it.

Enable address validation and configure the instance SMTP server and SES
account reader for the same sending account. The server requires an available
SES quota reading, enabled sending and a clear quota guard. The shared dispatcher
paces these messages alongside other transactional mail. Recipient rules, hard
bounce and complaint history, restore holds and the operator session are checked
again at handoff. A refusal before claim leaves the draft in place. If the
outcome is unknown, check the provider before explicitly resending.

Only the owner-wide Inbox can use this permission. Mapping a domain makes its
project's sending policy apply immediately. An entry left on the list can take
effect again after unmapping, so remove unused entries before changing
assignments. The setting does not grant access to mail, create a mailbox or
enable sending through the legacy Inbox.

#### Antispam rule modes

Inbound mail is judged by a small rule engine plus the SES verdicts above. Each rule is switched
per rule under **Settings > Inbox > Antispam rules** on the instance page, which also shows what
each rule caught: the number of messages, how many of them are still in the inbox or archive, and
the newest hits with a link to each conversation. Behind it is the instance setting
`inbox.filter.rules`, a JSON object from rule id to `off`,
`shadow` or `enforce`, which can also be set with the instance-session request
`PUT /api/instance/settings/inbox.filter.rules` (for example `{"some-rule": "enforce"}`); a
malformed rule id or unknown mode is refused (a well-formed id may be written before its rule
lands). A rule the setting does not name runs in `shadow`: a hit is
recorded on the message (its `filter_hits` in the API) and the mail arrives exactly as it would
without the engine — same folder, same push. Only `enforce` moves mail. Changing a mode takes
effect on the next delivered message, with no restart. Each rule that lands starts in shadow.

The first registered rule is `unknown-unverified`. It asks for `spam` when all of these hold for
one delivered message: SES did not verify the sender (no PASS among SPF, DKIM and DMARC — either
some of them failed, or none was checked on live mail), the sender is not trusted in that mailbox
(only **Always allow this sender**, or trust earned from your sent mail and starred conversations,
counts; having written before does not), and the message is not a reply — by its `In-Reply-To` or
`References` headers — in an existing conversation. A `Re:` subject on its own is not a reply for
this rule. Imported mail and your own sent copies are never judged, and mail SES itself verdicts
spam or virus still lands in Spam whatever the rule says.

Watch it in shadow first: on a fresh instance the rule runs in `shadow`, so nothing moves, and
every message it would have spammed carries a `filter_hits` entry naming the rule, its mode and
the reason — read them on the message in the API and check the senders it catches before trusting
the rule. When the catches look right, enforce it with
`PUT /api/instance/settings/inbox.filter.rules` and the body `{"unknown-unverified": "enforce"}`;
the next delivered message already follows the new mode, and `off` stops the rule judging (and
recording) altogether. Trusted senders and replies in existing conversations keep passing in
every mode, per mailbox.

Two more rules judge authentication failures, each switched the same way and likewise in
`shadow` when the setting does not name it — on a fresh instance both start in shadow, and on
an instance whose setting already names other rules the new ones still start in shadow:

- `dmarc-fail-unknown` asks for `spam` when DMARC failed, whatever the published policy says
  (`none` and a missing policy included), the sender is not trusted in that mailbox, and the
  message is no reply in an existing conversation. DMARC `quarantine`/`reject` mail keeps the
  SES verdict path and records no hit here: the verdicts already refuse it.
- `spf-dkim-both-fail` asks for `spam` when SPF and DKIM **both** failed, under the same trusted
  and reply conditions. One failure alone never fires it.

Mail SES itself verdicts spam or virus records no hit from either of these two (the
`unknown-unverified` hit above still stays as metadata), imports and your own sent copies are
never judged, and a merely seen sender — someone who has written before but earned no trust —
is judged like an unknown one. Enforced, either rule files the message in Spam isolated, with
no push, exactly like `unknown-unverified` enforced; a message several rules catch still
arrives once, with one hit per rule.

A fourth rule judges borrowed brand names, switched the same way and likewise in `shadow` when
the setting does not name it:

- `brand-impersonation` asks for `spam` when the sender's display name or the subject names a
  watched brand as a whole word (so `pineapple` never matches Apple, and `apples` does not
  either, while `cPanel/Webmail Admin` does match cPanel), the `From` domain is not one of that
  brand's own domains or a subdomain of one, and DMARC did not pass — a DMARC pass exempts the
  message outright, an SPF or DKIM pass alone does not. The trusted-sender and
  reply-in-a-conversation exemptions are the same per-mailbox ones as above, mail SES verdicts
  spam or virus records no hit from this rule, and imports and your own sent copies are never
  judged.

The brands it watches are your list, in the instance setting `inbox.filter.brands`: a JSON array
of `{"name": "...", "domains": ["..."]}` entries, set with
`PUT /api/instance/settings/inbox.filter.brands` or edited on the instance Settings page under
**Inbox → Brand impersonation**. A fresh instance seeds Microsoft, Google, Zoho, cPanel,
Interactive Brokers, Amazon, PayPal and Apple with the domains each legitimately sends from
(`google.com`, `microsoft.com`, `zoho.com`, `cpanel.net`, `interactivebrokers.com`,
`amazon.com` and its storefront domains, `paypal.com`, `apple.com`, among them). A listed domain
covers its subdomains — `accounts.google.com` is Google's — so list a brand's registrable domains
only, and never a mailbox provider anyone can sign up for (gmail.com, outlook.com, icloud.com and
the like): everyone can send from those, so listing one would switch the watch off for every
impostor holding an account there. An empty list (`[]`) watches no brand. Watch the rule in shadow
before enforcing it, as with the auth rules below: the false hits to expect are legitimate third
parties whose mail merely mentions a brand — a shop's payment receipt naming PayPal, say — from
their own domain with no DMARC pass. For a recurring sender like that, **Always allow this
sender** in the mailbox exempts them; otherwise keep the rule in shadow, or add the missing
brand domain to the list when a brand legitimately sends from a domain that is not seeded.

A fifth rule judges visual deception in the subject alone, switched the same way and likewise in
`shadow` when the setting does not name it:

- `homoglyph-subject` asks for `spam` when one word of the subject mixes Latin letters with Cyrillic
  or Greek lookalikes (the production billing fake: `Nоticе: Віllіng Uрdаtе…`; combining marks
  slipped between letters do not split the word), when the subject carries invisible characters
  (zero-width spaces and joiners, bidi and other control characters, U+FEFF and friends — a U+200D
  next to a letter counts, the joiner inside an emoji sequence like 👩‍💻 does not), or when
  letters or digits are fullwidth or mathematical forms imitating ASCII. Pure-language subjects are
  untouched: Ukrainian Cyrillic, Greek, Arabic and Hebrew pass, as do Polish diacritics and German
  ß/umlauts, emoji subjects, and fullwidth punctuation in CJK mail. Only the subject is judged — a
  mixed-script display name or body still passes. The trusted-sender (per mailbox) and
  reply-in-a-conversation exemptions are the same as above, and they are the whole allowlist: there
  is no extra setting for legitimate multilingual mail. Mail SES verdicts spam or virus records no
  hit, and imports and your own sent copies are never judged. Watch it in shadow first like the
  others: the false hits to expect are a first-time sender whose mail system inserts zero-width
  characters, or fullwidth-styled marketing subjects; **Always allow this sender** in that mailbox
  exempts a recurring one.

A sixth rule judges dangerous attachments, switched the same way and likewise in `shadow` when
the setting does not name it:

- `dangerous-attachment` asks for `spam` when an attachment's final extension is one an
  executable opens by — `.exe`, `.scr`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.js`, `.hta`, `.iso`,
  `.img`, in any letter case, and after trailing dots or spaces are trimmed, so
  `statement.PDF.EXE` fires but `statement.exe.pdf` does not — or when the attachment is HTML
  or SVG (by content type `text/html` or `image/svg+xml`, or by a `.html`, `.htm` or `.svg`
  name) and carries an `http` or `https` link in an `href` or `src` attribute. Only the first
  1 MiB of an HTML or SVG attachment is scanned for such a link. Archives are never opened: a
  zip with an executable inside it passes, deliberately. The trusted-sender (per mailbox) and
  reply-in-a-conversation exemptions are the same as above, mail SES verdicts spam or virus
  records no hit (a virus keeps its own path), and imports and your own sent copies are never
  judged.

  Enforced, this rule also refuses the downloads: the message's attachments and its original
  source answer `403`, as they do for a virus, under a separate flag the API shows as
  `has_dangerous_attachment` on the message (beside `has_virus`). Moving the message out of
  Spam does not lift the block. In shadow the flag is never set and downloads stay normal.
  Watch it in shadow first like the others: the false hits to expect are a first-time sender
  legitimately sending a script, an installer or a disk image, and ordinary HTML mail with
  links from a sender you have not marked trusted yet; **Always allow this sender** in that
  mailbox exempts a recurring one. A repair of the message from S3 never re-judges it — the
  block is recalculated only from the attachments the repair replaces, as the design describes.

Two more rules limit how much mail one sender sends a mailbox, each switched the same way and
likewise in `shadow` when the setting does not name it:

- `volume-address` asks for `spam` when one sender address has already sent more counted
  messages to this mailbox than its limit within the current 24-hour window — the first messages
  up to the limit pass, the next one and each after it fire.
- `volume-domain` is the same count summed over every address at the sender's domain, for the
  sender who rotates addresses inside one domain. The two windows are independent: one judged
  message counts once in each, and either rule can fire without the other.

The limits are the instance settings `inbox.filter.volume_address_24h` (default 5) and
`inbox.filter.volume_domain_24h` (default 20), whole numbers of counted messages per 24 hours,
set with `PUT /api/instance/settings/inbox.filter.volume_address_24h` (and likewise
`volume_domain_24h`) or in a full instance-settings save; zero disables that rule whatever its
mode, and negative or fractional values are refused. A window is fixed, not rolling: its 24
hours start at the first counted message, and the count restarts at the next judged message
after they run out. Windows are per mailbox — a sender's volume in one mailbox never fires in
another — and a domain's window is one window however the domain is spelled (Unicode name or
its punycode form). Expired windows are pruned opportunistically as judged mail arrives
(oldest first, a bounded batch per delivery), so the counter table stays bounded. Only judged
mail counts: imports are never counted, and neither are messages from a
sender trusted in that mailbox, replies in existing conversations, or mail the SES verdicts
already file in Spam, so a trusted transactional sender's traffic never spends the domain
window. While a rule is `off` (or limited to zero), judged mail drops that sender's open window
instead of counting, so switching it back on starts fresh. There is no exemption for bulk mail
or `List-Unsubscribe`: a mailing-list sender is counted like any other, and marking it trusted
in the mailbox (**Always allow this sender**) is the way to exempt it.

Watch both rules in shadow first like the others. The false hits to expect are legitimate
high-volume senders — alerts, notifications, receipts from an address you have not marked
trusted yet; the first ones over the limit are exactly what shadow is for. Enforce per rule
with `inbox.filter.rules` as usual (`{"volume-address": "enforce"}`), and tune the two limit
settings to the senders you actually have rather than enforcing the defaults blind: a domain
limit of 20 is wrong for a mailbox whose legitimate senders share one big provider domain, and
the trusted mark in that mailbox is the fix for a recurring sender, not a raised limit for
everyone.

A ninth rule remembers what you reported as spam, switched the same way and likewise in
`shadow` when the setting does not name it:

- `spam-memory` asks for spam when a delivery replays a template a manual **Report spam**
  taught it: the same sender address with the same subject or the same body, or another
  address at the same domain with the same body — or the same subject, when the subject is at
  least 12 characters long after normalization, so a waved "Hello" from a neighbour at the
  domain never fires on the subject alone. What it remembers is a fingerprint, not the mail:
  the sender address and domain, the subject with reply prefixes stripped, and a hash of the
  body text (trimmed, whitespace folded, lowercased, capped — quoted history inside the text
  body is part of the hash; an HTML-only message with no text part matches on subject alone).
  Only a hand-made report teaches
  it — mail SES or another rule files in Spam, and a patch onto mail already in Spam, leave no
  sample — and the sender-wide report/block moves teach from the messages they move, through
  the same patch. The usual guards apply: a sender trusted in that mailbox, a reply in an
  existing conversation by its references, and imports and your own sent copies are exempt or
  never judged, and mail the SES verdicts already file in Spam records no hit from it.

  Watch it in shadow first: a shadow hit still moves nothing but is counted on the sample, so
  the list is your evidence. **Settings > Inbox > Reported spam samples** lists the shared
  memory with each sample's match count and last match; **Forget** removes a sample, after
  which later mail stops matching it (copies already filed stay in Spam — forgetting never
  un-files anything). **Not spam** on a reported conversation forgets its samples by itself. A
  sample that keeps matching mail you want read is a false template: forget it, or mark the
  sender trusted in the mailbox. In the legacy (per-project) Inbox there is no settings list:
  the same list and forgetting are the inbox API's `GET`/`DELETE …/spam-samples`, on the
  project's own mounts. In the shared Inbox the samples are one instance-wide memory and
  matching against it is instance-wide — a report in any project teaches every mailbox — but
  listing and forgetting there are the instance owner's alone, from this settings page, like
  blocked senders: project mounts serve neither route there.

A tenth rule recognises bulk mail instead of judging content, switched the same way and
likewise in `shadow` when the setting does not name it:

- `bulk-archive` asks for `archive-no-push` — the Archive folder with no push, searchable
  mail that is **not** Spam and is not purged with it — when the message carries a
  `List-Unsubscribe` header in any form (https, mailto, several targets), or a `Precedence`
  of `bulk`, `junk` or `list` in any letter case. The sender must not be trusted in that
  mailbox, the message must be no reply in an existing conversation by its references, and
  mail the SES verdicts already file in Spam records no hit from this rule. Imports, repairs
  and your own sent copies are never judged. `X-Mailer` alone never fires it: a familiar bulk
  mailer (Mailchimp and the like) named only in `X-Mailer` passes like ordinary 1:1 mail; the
  header is captured inside the parser for identity only and is not shown anywhere.

In shadow nothing moves and no push is held; the trace is the message's `filter_hits`, as
with the other rules. The false hits to expect are newsletters you do want in the inbox and
transactional senders — receipts, alerts, notifications — from addresses that add
`List-Unsubscribe` and are not marked trusted in that mailbox yet. **Always allow this
sender** in the mailbox is the fix for a recurring one: trusted bulk mail passes normally,
inbox and push, in every mode. The limitation to know before enforcing: until a sender is
marked trusted there, an unknown transactional sender whose mail carries `List-Unsubscribe`
files in the Archive in enforce, push held — so run the rule in shadow first and mark the
senders you actually want in the inbox, exactly as with the volume rules above. The volume
rules still count bulk mail ahead of this one: `bulk-archive` sits last in firing order, so
an enforced spam rule catching the same message still decides first.

**Retroactive sweep of existing mail.** The rules above judge new deliveries only. To judge
what is already sitting in mailboxes — an imported backlog above all — use the retroactive
sweep (**Settings > Inbox > Retroactive spam sweep** on the instance page, or the inbox API:
`POST …/retro-sweep/preview` then `POST …/retro-sweep/apply` on the mount whose mail you
mean; the panel drives the shared instance Inbox, and a legacy project's own inbox is swept
through its project API):

1. **Choose the rules, then Preview.** Preview judges stored inbox/archive mail and moves
   nothing — no folders change, no spam-sample hit counts. The hits table names the sender,
   subject, date and firing rules per conversation. Tick only the rules whose stored-mail
   meaning you accept: `homoglyph-subject` sees the subject as stored (the invisible
   characters were stripped when the mail arrived, so that part of the rule is mostly
   history), and `dangerous-attachment` matches extensions only — an HTML or SVG attachment
   with an external link does **not** sweep in this version, because the link scan reads the
   file and the sweep does not. The two volume rules and `bulk-archive` cannot judge history
   at all (today's rate is not the past's, and the bulk headers were never stored); the panel
   lists them unavailable, and the API answers them as skipped rules with the reason. A rule
   still in `shadow` — or even `off` — for live mail sweeps history when you tick it here:
   the sweep's choice is yours, per run, and needs no settings change.
2. **Read the hits like shadow hits.** They are the same judgement the rule would have made
   at delivery, with today's trust tiers and references: a sender marked **Always allow this
   sender** in that mailbox never appears — check the senders and subjects before applying,
   exactly as with a week of shadow mode. Conversations with a draft are not previewed at
   all.
3. **Apply to the selected hits (or all).** Apply re-checks every conversation at that
   moment: one whose sender was trusted since the preview, or that gained a draft, is
   skipped rather than moved on the preview's word, and the answer's counts
   (`moved` / `skipped` / `skipped_mixed`) say how many landed either way. In the shared
   Inbox only the matching messages move — a legitimate reply in the same conversation stays
   in the inbox; in a legacy project inbox the whole conversation would move, so a mixed one
   is left in place whole (`skipped_mixed`) instead. Moved mail teaches the reported-spam
   memory like a manual **Report spam**, and every moved conversation comes back alone with
   **Not spam** if a hit turns out wrong — that is the undo, per conversation, any time
   before the 30-day spam purge.

**Shadow runbook — read this before enforcing either rule.** Enforcing on day one is how
legitimate mail ends up in Spam: forwarding and mailing lists break SPF and DKIM on good mail,
and plenty of legitimate senders still publish DMARC `none` or none at all. So:

1. **Observe at least a week of live mail in shadow first** — a full weekly cycle, newsletters
   and weekday senders included — before enforcing either auth rule. In shadow nothing moves
   and no push is held; the trace is the hit under **Settings > Inbox > Antispam rules** and a
   note on the message itself, naming the rule and its reason (`filter_hits` in the API).
2. **Review every hit before trusting the rule.** Open the caught messages and check who
   actually sent them. The false hits to expect are legitimate first-time senders and
   forwarded or list mail whose SPF/DKIM broke in transit. For a recurring legitimate sender,
   **Always allow this sender** in that mailbox (the **Sender** menu in the conversation) makes
   them trusted there, and later mail from them passes in every mode; replies in existing
   conversations already pass. A rule that keeps catching mail you want to read stays in
   shadow (or goes `off`) — that is a finding about the senders, not a reason to tune the rule
   blind.
3. **Enforce per rule, one at a time**, in the **Antispam rules** list. Reviewing one rule's hits says nothing about the
   other's. Enforce the first when its week of hits reads clean, watch the next stretch of
   live mail (Spam folder and any "where did this go?" reports), then do the same for the
   second. From a script, message bodies like `{"dmarc-fail-unknown": "enforce"}` or
   `{"spf-dkim-both-fail": "enforce"}` sent to
   `PUT /api/instance/settings/inbox.filter.rules` switch that rule on from the next delivered
   message, with no restart. The body replaces the whole map, so include every other rule you
   want kept non-default — for both auth rules together, name both — or they fall back to
   shadow. `off` for a rule stops it judging and recording altogether, and returning it to
   shadow is the same request with its mode changed back.

#### Blocked senders

A blocked sender never reaches a mailbox. In the mail app, **Block sender…** in the
conversation's **Sender** menu blocks the newest sender by address or by domain, everywhere
on the instance by default, or for that project or mailbox only; a domain block matches that
exact domain only, never a subdomain. **Settings > Inbox > Blocked senders** lists the blocks
with how many messages each has dropped; **Unblock** removes one. Unblocking lets later mail
through again — dropped mail is not redelivered, and mail already in a mailbox stays there
unless the block was created with retroaction (next paragraph).
Matching tries the signed notice's envelope sender first, then the `From` header; mail found by
the S3 sweep has no envelope and matches on `From` alone. A block with an expiry stops matching
when it passes. There is no SES-side sender condition to set: this is decided here, in intake.
No Lambda bounce before S3 is set up either — the blocked sender is accepted by SES and silently dropped here, with no DSN back ([D220](design/09-decisions.md#d220-no-ses-lambda-bounce-before-s3-413-2026-12-31)).

**Block sender…** also chooses what happens to the sender's existing conversations in the
inbox or archive, in the chosen scope: move them to Spam (preselected), move to Trash,
delete them forever, or leave them in place. The result shows how many conversations moved,
were deleted, or were skipped. A conversation moves with your replies in it, and one moved to
Spam can come back alone with **Not spam**. Where somebody else wrote in the same conversation,
their mail stays: a shared Inbox moves or deletes only the blocked sender's messages, and a
legacy project Inbox leaves such a conversation in place and counts it as skipped. Existing mail is matched on its stored `From` header (the envelope sender is not kept
with stored mail), so a sender caught only by envelope at intake may have no existing
conversation moved. Deleting forever leaves a conversation with a draft in it in place and
reports it as skipped; delete the draft and post the same block again with the retroactive
choice (in the dialog, or `POST /api/instance/inbox/sender-blocks` with
`"retroactive": "spam" | "trash" | "delete"`) to finish the rest. A mute has no retroactive
choice: it only archives future mail.

**Report all mail from this sender…** and **Report all mail from** *domain***…** in the same menu
do the move without the rule: the dialog counts the conversations first (in the inbox or
archive, in this view's mailbox when the list is filtered to one), and confirming moves them
all to Spam, your replies included — other people's mail in a shared conversation stays, as with
a block — and one conversation can still come back alone with **Not spam**. The domain variant matches that exact domain only,
never a subdomain. Nothing is blocked or muted: later mail from the sender still arrives, and
conversations already in Spam or Trash are left alone. In a shared Inbox the action stays in
the view it was started from — a project's view moves only that project's copies, the
owner-wide view every copy it can see.

**Always allow this sender** (in the same menu)
marks the conversation's sender as trusted in this mailbox only, and the menu shows whether
the mark is on. Trust is also earned on its own: someone you have sent mail to (your answers in
their threads included), or whose conversation you starred, is trusted in that mailbox from
then on — un-starring does not revoke it. Turning the always-allow mark off removes only the
mark you set by hand; a sender you have sent mail to stays trusted. Trust files no mail by
itself: the antispam rules that judge only unknown senders let a trusted one pass. It does not affect suggestions in the compose address box,
which keeps offering everyone seen or trusted, as before.

A **muted** sender is the softer sibling, on the same list with a **Mute** badge: its mail is
delivered as usual but filed in the archive with no push — searchable, kept in S3 for the usual
retention, and threaded among the muted replies themselves — even when SES calls it spam. A
muted reply to a conversation that is still in the inbox does not join that conversation: the
original stays in the inbox untouched and the reply starts the archive thread. The one verdict a mute does
not beat is a virus `FAIL`: that still files spam with downloads refused. **Mute sender…** is
in the same menu (same address/domain and scope choices), and
**Unmute** on the settings list removes a mute; later mail then reaches the inbox with its push
again, while mail already archived stays there. When a block and a mute both match the same copy
the block wins and the copy is dropped. The settings list counts each rule's hits by its action
(dropped for blocks, muted for mutes), and the hits journal keeps the action that fired.

### 5. AWS: subscription and receipt rule

1. **Subscribe iglo.email.** In SNS, create a subscription on the new topic: protocol **HTTPS**,
   endpoint `https://news.example.com/webhooks/service/ses/inbound`, and **Enable raw message
   delivery off**. iglo.email confirms it by itself. If it stays "Pending confirmation", check the ARN and the switch
   in step 4, then select the subscription and choose **Request confirmation** (the label may differ). SNS then
   sends the confirmation to iglo.email once more.

   **Go on only when the topic has exactly one subscription, it is confirmed, and its endpoint is letter for letter
   the one above.** Any other endpoint would get a notice of all your mail. Delete a wrong subscription. While it is
   pending you cannot: SNS removes it by itself after 48 hours, so wait for that and look again.
2. **Make SNS retry for about an hour.** By default SNS tries three more times, 20 seconds apart,
   then gives up. Edit the subscription, turn off the default delivery policy and set this one:

   ```json
   {
     "healthyRetryPolicy": {
       "numRetries": 100,
       "numNoDelayRetries": 0,
       "numMinDelayRetries": 0,
       "numMaxDelayRetries": 0,
       "minDelayTarget": 35,
       "maxDelayTarget": 35,
       "backoffFunction": "linear"
     }
   }
   ```

   That is 100 retries, 35 seconds apart, about 58 minutes. AWS allows at most 3,600 seconds. A
   message that SNS gave up on is not lost: it is still in the bucket, and iglo.email looks there
   itself (step 10).
3. **Open the rule set.** Check that your notes from step 1 are still right. **Only one rule set can be active in
   a region, and activating another one switches the first off.**

   - If none is active, create the set `inbound-mail`.
   - If one is active, add your rule to it. Do not create or activate another.
   - **No other rule may match your two domains or an address in them.** All matching rules run, and another one can
     bounce mail that yours has stored, or stop yours. That can depend on the message: the action "Publish to Amazon
     SNS topic", for example, bounces only mail over 150 KB, so a small test does not show it. Whoever owns such
     a rule has to give it recipient conditions that name only its own domains. Do that before you create yours,
     and check that the other service still works.
   - An IP address filter must not block the servers that will send you mail.
   - If such a rule or filter cannot be changed, leave it alone and use another receiving region. Each region has
     its own rule set and filters. Start again at step 1, point 5.
4. **Create the rule** `iglo-email-inbox` in that set:

   - Status: **Enabled**.
   - Transport Layer Security: leave it not required. Otherwise SES refuses mail from servers without TLS.
   - **Spam and virus scanning: Enabled.** The spam folder and the virus block depend on it.
   - Recipient conditions: add `trial.example.com`. Never leave the list empty: a rule without
     conditions takes the mail of every verified domain in the account.
   - Action: one only, **Deliver to S3 bucket**, with the bucket `example-inbound-mail`, the object key
     prefix `inbound/` and the SNS topic `iglo-email-inbox`. Do not use the action "Publish to Amazon
     SNS topic": it bounces mail over 150 KB and leaves no copy.
   - **Message encryption: off.** With it on, SES encrypts each message before it reaches S3, and iglo.email
     cannot read it. It leaves such mail in the bucket, where the lifecycle rule deletes it after 60
     days. The bucket's own SSE-S3 encryption is a different thing and is fine.
   - IAM role: leave it empty. The two policies of step 3 are enough.

   If SES says it cannot write to the bucket or publish to the topic, compare the region, account ID,
   rule set name and rule name in both policies with the real ones.
5. If you created the set, choose **Set as active**.
6. Press **Check connection** again. SES writes a small test object, `AMAZON_SES_SETUP_NOTIFICATION`,
   when a rule is saved. The check skips it, so the answer is the same as in step 4. The check cannot
   test the topic or the permission to delete, and tests reading only while a message is in the bucket. The trial
   tests all three.

### 6. Trial on a subdomain

1. Add one DNS record. It does not affect mail to `example.com`:

   | Name | Type | TTL | Value |
   |---|---|---|---|
   | `trial.example.com` | MX | 300 | `10 inbound-smtp.us-east-1.amazonaws.com` |

   Check it with `dig +short MX trial.example.com`.
2. From an account somewhere else, send a message to `hello@trial.example.com`. It should appear in the
   app within a minute. Check that:

   - the instance Projects page counts one delivered original kept in S3, and the message's object is
     still under `inbound/` in the bucket. With 0 days to keep, both would be gone. The object
     `AMAZON_SES_SETUP_NOTIFICATION` always stays, and iglo.email ignores it;
   - a message with an attachment of a few MB arrives, and the attachment opens;
   - your answer arrives, not in spam, and the answer to that one joins the same conversation;
   - a message to `nobody@trial.example.com` shows up under **Settings > Undelivered mail**. Press
     **Delete** there. Its object must disappear from the bucket within a minute, whatever the days to
     keep. That proves the permission to delete;
   - a message you send to `bounce@simulator.amazonses.com` is soon marked "This message didn't
     reach everyone". That proves the bounce topic works for the inbox too. If the mark does not come, bounces of
     `example.com` do not reach the topic: check line 4 of the list before you go on.
3. Set up your phone (step 9) and check that a new message gives a notification.
4. Take a backup and verify it.

Use the trial for a few days before you go on.

### 7. Move the real domain

This is the worked example for leaving Zoho Mail. Any other host works the same way, with its own
server name and app password. **Keep the old account open and paid until the last point.**

**A few days before**

1. **If the domain uses MTA-STS** (step 1), change its policy first, because this has the longest wait. Without it,
   go to point 2.

   - If `_mta-sts` or `mta-sts` points to the old host, that host controls the policy. Publish the same file and
     record yourself first: you need your own before you close the account.
   - In the policy file, add the line `mx: inbound-smtp.us-east-1.amazonaws.com`, keep the old host's `mx:` lines
     and set `mode: testing`: senders then deliver even if a check fails, which is safer during the move because
     AWS does not say whether its receiving servers pass `enforce`.
   - Then give the `_mta-sts` TXT record a new `id`. The file comes first, or senders may save the old one again.
   - Wait until the old TTL of every DNS record you changed is over, and after that as long as the **old** file's
     `max_age` says, in seconds. That is often weeks. Until then a sender may still use its saved copy.

   - If `dig +short TXT _smtp._tls.example.com` prints nothing, add that TXT record with the value
     `v=TLSRPTv1; rua=mailto:postmaster@example.com`. Large providers then mail you a daily report about encryption.
     If there is a record, the reports go to the address in it.

   Keep both hosts in the policy until point 15, so that it also fits a roll back.
2. Lower the TTL of the domain's MX records to 300 seconds. Then wait at least as long as the *old*
   TTL, so that no server still holds the records with the long one.
3. Go through your list of addresses from step 1. In Zoho they are in the Admin Console. Create every mailbox and
   alias that you will read here, also `postmaster@` and the address your DMARC reports go to. For
   everything marked **Nothing**, give its readers their new address now, let them test it and tell their senders. Copy
   their old mail there too: it is deleted with the old account, and the import below is only for mail that you may
   read. Create the old address here as well, so that you can forward what still comes to it.
   Devices and programs that send through the old host need their new sender before point 14.
4. Add the recipient condition `example.com` to the rule `iglo-email-inbox`. This moves nothing yet,
   but **without it SES refuses the domain's mail** once the MX points there. Then:

   - **Look at all the other rules again.** None may match `example.com` or an address in it
     ([step 5](#5-aws-subscription-and-receipt-rule), point 3). The trial and the test below cannot prove that.
   - **Test the condition before the switch.** Hand a message directly to SES, past the MX record. Do it from a
     computer that may connect to port 25: many home connections and cloud servers may not. Use an address of
     your own at another domain as the sender:

     ```sh
     printf 'From: you@example.net\nTo: hello@example.com\nSubject: Direct test\n\nHello\n' |
       curl --crlf --connect-timeout 20 --url smtp://inbound-smtp.us-east-1.amazonaws.com:25 \
         --mail-from you@example.net --mail-rcpt hello@example.com --upload-file -
     ```

     The message must appear in the app within a minute, and no bounce may come to the
     sender. It can be in Spam, because it does not come from
     your domain's real mail server. If SES refuses the recipient, correct the
     condition, and check that `example.com` is verified in this region. If the connection times
     out, port 25 is blocked: use another computer. If SES refuses the computer's IP address, do the same.
     **Do not switch before this test has worked.**

**Import the history**

At Google Workspace, do what [step 8](#8-import-from-gmail) says instead of points 5 and 6, then go on with point 7.

5. In Zoho Mail, open Settings > Mail Accounts, choose the address and tick **IMAP Access**. In the same
   IMAP section, tick **Include Archived emails**, and check in the folder settings that every folder
   you want is selected, since only those are offered over IMAP. The free plan has no IMAP. An
   organization admin can also block it. Note the server name shown there:
   `imappro.zoho.com` for a paid account with its own domain, but it differs by account type and data
   center ([IMAP access](https://www.zoho.com/mail/help/imap-access.html)).
6. Create an app password: Zoho Accounts > Security > App Passwords
   ([how](https://help.zoho.com/portal/kb/articles/generate-an-app-specific-password)). It is needed
   when two-factor or SAML sign-in is on, and it can be revoked afterwards. Type it without spaces.
7. In the project, create a role with only the permissions `inbox:get` and `inbox:manage`, and an
   [API user](#api-access-to-the-inbox) with that role **only for the import**. Then run this for each mailbox at the old host, on the server or on another Linux
   computer (x86-64 or arm64) with the `iglo.email` executable. `read -rsp` needs bash:

   ```sh
   read -rsp 'API user (name:token): ' IGLO_API_TOKEN && export IGLO_API_TOKEN
   iglo.email inbox import-imap --url https://news.example.com \
     --mailbox hello@example.com \
     --host imappro.zoho.com --user hello@example.com
   ```

   - `--url` is the root URL of the project that has the mailbox. `--mailbox` is the mailbox **here** that
     gets the mail: its main address or one of its other addresses. `--user` is the full address at the old host.
   - The command asks for the app password. It is kept in memory for the job and never stored.
   - The import runs in the server. Ctrl+C stops only the display. One import runs per project at a time.
   - It only reads. Nothing changes in the old account.
   - Sent mail stays sent mail. Read and starred marks are kept. The old inbox goes to the inbox and every
     other folder to Archive.
   - **Trash and spam are not imported.** iglo.email recognises them by the server's mark or by a common name, so a folder with another name
     can come in. The command lists the folders it skipped. Move a message you want
     to keep to another folder in the old account, then import again.
   - Drafts are skipped too. With `--include drafts` they come in as **received** mail in Archive, not as
     drafts you can send.
   - Messages over 40 MiB cannot be imported. Point 8 says how to keep them.

   The app has the same import under **Settings > Import mail**. For Zoho choose **Another provider** and
   enter the server name.

   - The app password is cleared from the form at every start, so enter it again for the next import.
   - You can close the page as soon as the app shows that it is signed in to the old account.
   - At the end the app lists what was imported, what was here already, the folders it left out, and what failed.
   - If the state of a running import is unknown, the app cannot ask the server about it: the connection is gone, or
     someone turned receiving off, which stops the import. Correct that and reload the page. If the import has
     stopped, start it again.
8. **An import is good when** the last status line says `completed` and every failure it counts is "Message exceeds
   40 MiB". The command names the folder of each one, and they fail again in every import, so the
   command ends with exit code 1 although the import is good. Find them in the old account
   by size, download each as a file, open it once and keep it with your backups. If their number does not match, or
   anything else failed, see [An import that stopped](#messages-and-what-to-do). Then open a few old messages here,
   one with an attachment.

**You can repeat an import at any time.** It continues where the last one ended and adds nothing twice, as a rule also
when a message already arrived here through SES. Use the same `--host`, `--port`, `--user` and `--mailbox`
each time. Two things to know:

- Mail you deleted here for good stays deleted, even if the old server starts a folder over, the message was
  moved to another folder there, or you write the server name differently. In those cases the import says that it
  "was left out because you deleted it here for good". An ordinary repeat only counts it among the duplicates.
- If a reply that you sent from here also has a copy in the old account's Sent folder, it shows twice in the
  conversation. SES gives the sent message a new Message-ID, so the two cannot be matched. **Leave both.** The
  app moves and deletes only whole conversations, so deleting the copy would delete the original and every
  answer with it.

**Backups, before the switch**

From the switch on, this server can hold the only copy of your mail ([why](#backups-and-the-mail-you-can-lose)). So first
set up the [nightly schedule](#nightly-schedule), with a copy that leaves the server and a message to a person when a run
fails. Wait for one scheduled run, then fetch its copy back from the other place, unpack it and check it with
`iglo.email backup --verify`.

**Switch day: checklist**

Until point 9 nothing has changed for the people who write to you, so you can stop here without undoing anything.
Go on only when you can tick every line:

- [ ] The trial worked, and so did the direct test of `example.com` in point 4.
- [ ] No other receipt rule matches `example.com` or an address in it. Look once more.
- [ ] Every address on your list has a mailbox or alias here. The readers of every **Nothing** address use their new one.
- [ ] If the domain uses MTA-STS, the published policy names both hosts and the wait of point 1 is over.
- [ ] Every import was good (point 8).
- [ ] The old MX records are written down, their TTL has been 300 for longer than the old TTL, and today's backup is
      verified.
- [ ] The nightly backup runs by itself, and a copy fetched back from outside the server passed `backup --verify`.

9. **Switch.** Replace **all** the domain's MX records with the single record
   `10 inbound-smtp.us-east-1.amazonaws.com` on `example.com`, **with TTL 300**. A new record often gets a
   default of hours, and going back would then take as long. Do not keep an old one beside it:
   mail would then go to either host. Do not touch the MX of `bounce.example.com`.
10. **Test at once.** Check with `dig +short MX example.com`, then send a message from outside to each address on your
    list, and with a catch-all also to an address you invent. Do not send from an account at the old host, which may
    deliver it inside itself. Each one must arrive in the app, and no bounce may come back. Answer one of them. **If
    something is wrong and you cannot correct it at once, [roll back](#7-move-the-real-domain).**
11. **Import again now,** with the command of point 7, so that the last days before the switch are here too. From now
    on, write only from the app. In the evening, look at the Projects page, **Settings > Undelivered mail**, Spam and
    the instance Logs.

**The weeks after**

12. Keep the old account open for at least two weeks. Some servers keep the old MX longer than its TTL,
    and mail from other customers of the old host may still be delivered inside it. Until point 15, leave SPF,
    the old host's DKIM key and DMARC as they are. The app's answers pass without a change there: SES signs them, and
    SPF passes through the MAIL FROM subdomain.
13. **Import again** with the same command two days after the switch, and then once a week. Before each
    import, look in the old account's spam and trash and move what you want to keep to another folder.
14. **Run the last import only when the old account has received nothing new for a week.** Check that in the
    old account itself. An import takes the mail that is in a folder when it opens it; what comes later waits
    for the next import. So nobody may send or receive there after the last one. It must be good
    (point 8). Then take a backup and verify it.
15. Only then clean up, in this order:

    - Revoke the app passwords and disable the import's API user. Its token can read mail and delete it for good.
    - Remove the trial's MX record, then its recipient condition. You can leave the trial mailbox. **Deleting it
      deletes its conversations for good**, also those of real addresses you added to it.
    - With MTA-STS, take the old host out of the policy file. Go back to `mode: enforce` only if the TLS reports
      show no failures for the new host; otherwise stay with `testing`. Then change the `id`.
    - Remove the old host's `include:` from SPF and its DKIM records, and raise the MX TTL. If nothing else sends
      with the domain in its envelope, SPF can end as `v=spf1 -all`; the MAIL FROM subdomain keeps its own record.
    - Export what you still need from the old account, such as calendars and contacts. Then close it. That deletes
      the mail there, and there is no way back.

**Roll back.** You can do this until the old account is closed. If you have begun point 15, first undo what you did of
it: put the old host's `include:` back into SPF, keeping any that you added for a device's new sender, put its DKIM
records back and, with MTA-STS, the file with both hosts and `mode: testing`, then a new `id`. Wait until the TTL of
these records is over.

Then put the old MX records back, with TTL 300, and change nothing else. Mail returns to the old host within minutes,
but some servers keep the new MX longer. So leave the receipt rule, the
bucket, the topic and the settings on **for two more weeks**, and until nothing new has come this way for a week and
**Settings > Undelivered mail** is empty. Only then undo other lines of [the list](#every-change-in-order), if you
want to: the receipt rule first, and what it needs only after the two days that [Turning it off](#messages-and-what-to-do)
asks for. You never need a backup for this: the release and the data stay as they are.

**Mail that arrived here is not copied back to the old host.** It stays here, so forward what you need before you turn
anything off. The same goes for answers you sent from the app: they are not in the old host's Sent folder.

### 8. Import from Gmail

Use the command from step 7 with `--host imap.gmail.com` and the full Gmail address as `--user`. If the domain
itself is at Google Workspace, follow all of step 7: the switch and the last import work the same way.

- Turn on 2-Step Verification and create an [app password](https://support.google.com/accounts/answer/185833).
  Your normal password does not work. Google does not offer app passwords to accounts with
  Advanced Protection or with 2-Step Verification by security keys only, and a work or school account
  may not have them either.
- A personal account has IMAP always on
  ([Gmail Help](https://support.google.com/mail/answer/7126229)). In a Workspace account the
  administrator may have to allow it.
- In Gmail's settings, under Forwarding and POP/IMAP, do not limit the size of IMAP folders, and under
  Labels leave "Show in IMAP" on for All Mail. Otherwise older or archived mail is not offered.
- "All Mail" is always read, last, and adds only what no other label had. Mail with the Spam or Trash label is left
  out. Labels themselves are not kept.
- The import takes the whole account. You cannot choose one label, so do not point it at a private account
  that only collected the business mail unless you want all of it here.

### 9. The app on your devices

The app is one web app for all projects, always on the instance host. A project's own host sends you there.
There is nothing to get from a store.

**iPhone and iPad** (iOS or iPadOS 16.4 or newer):

1. In **Safari**, open `https://news.example.com/_/inbox` and sign in.
2. Tap Share, then **Add to Home Screen**. Keep "Open as Web App" on if it is shown, and tap Add.
   ([Apple's steps](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios))
3. Open the app **from the Home Screen** and sign in again if it asks. Notifications work only there. In a
   Safari tab the Notifications page shows these steps instead of the button.
4. In the app, tap the menu button at the top left, open **Settings > Notifications**, tap **Turn on
   notifications** and allow them.
5. Tap **Send a test** beside "this device" in the list below. The notification comes in a moment.

**Android** (Chrome): open the same address, tap More, then the install entry
([Google's steps](https://support.google.com/chrome/answer/9658361?co=GENIE.Platform%3DAndroid)), then do
points 4 and 5. **On a computer**, open the address in a browser and do points 4 and 5. Installing is optional.

On a phone or tablet the app offers this by itself: tap **Install**, or follow the steps shown on an iPhone or iPad.
After **Not now** it doesn't ask again on that device. **Install app** at the top of **Settings** stays, also on a
computer, wherever the browser can install.

The app is called **iglo.email** on the home screen. An app installed before 2.14.1 is still called "Inbox":

- **Android:** open the app. Within a day or so Chrome asks about the new name. Tap **OK**, not **Uninstall app**.
  The name changes after you close the app, while the phone is charging on Wi-Fi
  ([how Chrome updates apps](https://web.dev/articles/manifest-updates)).
- **Computer:** Chrome 144 and newer offer it in the app's menu as **Review app update**
  ([details](https://developer.chrome.com/blog/improvements-to-web-app-updates)).
- **iPhone and iPad**, or to have the name at once: remove the app and install it again, then do points 4 and 5 again.

You get a notification for new mail in the inbox and for a bounce of your own message, not for spam or
imported mail. Up to 20 devices can have them on. **Sign out** in the app also stops them on that device.
Signing out on the admin pages doesn't, so use the one in the app, or remove the device in the list.
If the app could not finish and you chose **Sign out anyway**, check the list afterwards, on another device or after
signing in again, and remove this device if it is still there. In a rare case the server cannot tell which one it was.
Remove a lost device in the same list, and change the admin password.

**"Notifications are off on this device"** means that they were on here and have stopped: you withdrew the
permission in the phone's settings, someone removed this device from the list, or the browser or its push
service ended the subscription. Mail still arrives. Tap **Turn on**. If the permission is blocked, the
Notifications page says so: allow it in the settings of the phone or browser first.

### 10. Every day

Under **Mailboxes**, choose a project to see its mailboxes, even if it has only one. Choose a mailbox
to see its whole Inbox, or expand the domain and address count beneath it. **Primary** selects only
the main address. An alias selects that address, and **@domain** selects every address at that exact
domain in this mailbox. Changing folders or searching keeps the selection. Choose the mailbox again
to clear the address or domain filter, or the project to see all its mailboxes.

Incoming mail matches the delivery address saved with the message, including blind copies. For IMAP
imports that address may be the primary if the original recipient was unclear. Sent mail matches
**From**. A conversation appears once even when several messages match. Drafts appear separately,
each under its own **From** address.

**Look at the instance Projects page** (`/_/admin/instance/projects`). Each project shows its unread count, and two
warnings appear only when something needs you. You act on both in the app, under **Settings > Undelivered mail**:

- **"… late and not delivered yet"**: messages that were not delivered within 10 minutes or failed once.
  The page gives the reason for each one and, where it is known, the addresses that still wait. After a failed delivery iglo.email keeps trying, after 1 minute at first
  and later every hour: read the instance Logs and fix the cause below. Messages that are encrypted, have no mail
  header or are gone from the bucket count too, and those are not tried again. They keep the warning on until you
  dismiss them. A failed repair of a message whose original is kept in S3 isn't tried again by itself either, until its
  days to keep are over: fix the reason it gives, then press **Try again**. **Dismiss** leaves the original in S3. For something that is not mail the button says **Delete
  original from S3**, and does that.
- **"… waiting for you to decide where it goes"**: usually no mailbox takes the address. **Add this address**
  delivers the message, and anything else waiting for that address, by itself.

  If the page offers **Try again** but not **Add this address**, the address changed hands after the message arrived,
  for example from one project to another. The page gives this reason too. The same happens when a notice was lost and you added the mailbox after the
  message arrived, or when a notice has no usable arrival time and the address, or a
  catch-all for its domain, ever changed hands. Such a message waits for you, also when a
  mailbox takes the address, with the one exception below. Look at the recipients, check under **Settings > Mailboxes** that the right mailbox has
  the address, or add it there. Then press **Try again**. A late message whose address changed hands has the same button.
  If the attempt fails, it needs your decision again.

  **Delete** removes a message for good, from S3 too. What you leave there is deleted by the 60-day lifecycle rule.

**Each of the two lists shows only the newest 100 messages** and doesn't say so. Older ones appear as you settle newer ones.

A third line, "… delivered originals kept in S3.", is only a count. It needs nothing from you.

<a id="mail-for-an-address-that-changed-hands"></a>**Mail for an address that changed hands: the one exception.** If SES's notice about a message never arrived, iglo.email knows only when the
message was written to S3. SES can write it up to 36 hours after it received it. If the address moved in between, **the new owner gets the message
without review**, and iglo.email can't tell you that it happened. A notice that comes later doesn't undo it.

- If a new owner must never see mail meant for the old one, don't move the address. Give the new owner another one.
- `PublishFailure` in CloudWatch around the time of a move (below) is a sign that SES may have stored mail late.

**When a notice is lost.** At start, after a change of the inbox settings and every 5 minutes, iglo.email looks
in the bucket for messages older than 70 minutes that it does not know. So after a long outage mail comes
in by itself, up to about 75 minutes late. Such a message has lost its delivery envelope: if one of your
addresses was only in Bcc, that mailbox may not get its copy.

**SES could not store a message.** iglo.email cannot see this: it knows only what reached S3 or came as a notice. In
CloudWatch, in the receiving region, under Metrics > All metrics > SES, look at the metrics of your receipt rule and of
its rule set:

- `PublishFailure`: an attempt failed, for example because the bucket's or the topic's policy was changed. SES may try again.
  Compare both policies with step 3 and correct them at once.
- `PublishExpired`: **SES has given up**, after 36 hours or because of an error that it does not repeat. The message may be
  in neither S3 nor iglo.email. The metric does not name the message or its sender. Ask the people whose mail you expected
  from that time to send it again.

This is the only sign that such a message is lost, so set a CloudWatch alarm that writes to you when `PublishExpired` of the
rule set is above 0. The metrics appear only after the first mail that matches a rule.

**Spam.** A message that fails SES's spam check, or fails DMARC where the sender's domain asks for
quarantine or rejection, goes to Spam without a notification. Look there now and then: spam and trash are
deleted after 30 days, except a conversation with an unfinished draft in it. In a message with a virus, the attachments and the
original cannot be downloaded.

**Who sent it.** Each received message says what is known about its sender, and **How we know** lists the evidence:
the three checks, where an answer would go and where the links really lead.

- **This is probably fake**: the address shown most likely belongs to somebody else. Delete the message, unless you
  expected it and somebody forwarded it to you: a forward can break the checks too.
- **The name shows "…", but this comes from …**: the name borrows a brand or an address. Mailing lists and
  some company systems do that too, so ask yourself whether you know that domain. The brands are the list in the
  instance's Inbox settings. Add a domain there when a real one is missing.
- **We couldn't verify that this came from …**: a check failed or none confirmed the sender. Do not trust links or
  payment requests in it.
- **Its sender line can't be read as one address** or **It doesn't show a sender's address**: treat it like the one above.
- **We can't confirm that this comes from …**: nothing failed, but nothing proved the address either.
- **Confirmed: this comes from …**: the address is real. A swindler can own a domain too, so read which one it is.

#### Originals in S3 for the first weeks

With **Days to keep delivered mail in S3** at `0`, iglo.email deletes a message from S3 as soon as it is stored
here. **Set `30` for the first few weeks.** If a message was stored wrongly, or you have to go back to a
[backup](#restoring-a-backup), it can then be put right from its original. When everything has run well for a few
weeks, set `0`. That deletes all kept originals and every new one after delivery.

- **Privacy: while this is on, even a message you delete forever here stays in S3 until its days are over.**
- The days count from delivery. The lifecycle rule counts from arrival and knows nothing about delivery, so
  keep it at 60 days: a message that waited up to 30 days still gets its 30. One that waited longer gets less.
- Before iglo.email deletes an original, it checks that the message is still stored here. If the message is missing or
  damaged, it restores it first. If it cannot, it keeps the original and warns you. It does not notice an attachment
  that is missing on its own. That needs a repair.

**To repair the stored mail,** open the **Inbox** tab of the instance settings and press **Repair mail from S3**, below
**Days to keep delivered mail in S3**. It works only while receiving is on, and with the saved settings. It reads
every kept original again and replaces what is stored here. It works in the background, one message at a time, and
new mail goes first. Folders, read and starred marks and your
replies stay. There is no notification, and mail you deleted for good does not come back. You can repeat it at any
time. The page counts the messages that are repaired, waiting, failed and skipped. You can leave the page and come
back: it shows the last repair again. If a message failed, the reason follows, and the instance Logs name the message. Correct the cause and press the button again. "Skipped" are
messages that need no repair here, such as mail you deleted for good.

#### Backups and the mail you can lose

**With 0 days to keep, the S3 copy is deleted once a message is stored in iglo.email. From then until your
next off-site backup, the server's disk holds the only copy.** If you lose the disk in that time, you lose that
mail, and neither AWS nor SNS can send it again. With one backup a night, that can be a whole day of mail. While
originals are kept, received mail can be fetched again. **Mail you sent is never in S3.** Only a backup has it.

- Back up more often if a day is too much. Each run is a full copy, so check its
  [size and schedule](#nightly-schedule) first.
- Copy every backup off the server. One on the same disk does not help.
- Watch the age of the newest off-site backup, and test a restore.

#### Restoring a backup

What stops depends on what you [restored](#restore):

| You restored | What is held | What goes on |
|---|---|---|
| `instance.db`, alone or with projects | Receiving, sending and notifications in every project. Mail waits in S3 and SNS gets a `503` | Only the clocks: the days to keep and the 60 days of the lifecycle rule |
| One project | That project's sending and new mail. Its mail waits in S3 and is delivered after the release | **Everything else:** the instance takes notices and looks in the bucket, and other projects receive, send and have their originals deleted |

After a project restore you do not have to stop the other projects. An original that the restored project is
missing is not deleted: iglo.email first tries to put the message back, fails while the hold is on, and keeps
the original. The exception is a mailbox that you added after the backup: the restored project does not know it,
so its originals are deleted when their days are over. Attachments that are missing on their own are not
noticed, so raise the days to keep before you begin (point 1). In both cases, if the review takes long, raise
the lifecycle rule first.

This is another reason to keep originals for 30 days in the first weeks: a backup does not have the mail that came
after it, but S3 still does.

1. Set **Days to keep delivered mail in S3** to `30`, and do not lower it until you are done. For one project, do it
   **before** you stop the server for the restore. A restored `instance.db` brings back the number it had at
   the time of the backup, so then do it after the restore and before the release.
2. Release every hold that the restore placed: `instance.db` if you restored it, and each restored project
   ([Restore](#restore)). While one is on, a repair is refused or fails, and the page says that a hold is the
   reason. Mail that is newer than the restored `instance.db` then comes in by itself, once it is about 70
   minutes old. The button in the next point does not cover it.
3. **Press Repair mail from S3 before the days to keep run out** (instance settings, **Inbox** tab). It puts back what
   the instance knows but a restored project does not have: whole messages, and also attachments that are missing from
   a message that is there. Nothing else brings back such an attachment. It also finds a copy for a Cc address that an
   earlier repair added and an older `instance.db` does not know.
4. Look at the Projects page, **Settings > Undelivered mail** and the instance Logs.

What this cannot do:

- It brings back received mail only. Mail you sent, drafts, and folders and marks changed after the backup are gone.
  Imported mail was never in S3: run the import again.
- **Mail you deleted for good after the backup can come back,** because the backup does not know that you deleted it.
- A mailbox you added after the backup is gone. If you restored only the project and add the mailbox again, it is a
  new one: mail that was already delivered to the first one is not put into it.
- If an address moved to another project after the backup, the restored databases may not know it. Check who has each
  address before you release the hold: waiting mail then goes there without asking you.
- If the backups are older than a message and your address was only in its Bcc, iglo.email cannot tell that the
  message was for you.

**A test copy must never reach the real bucket.** It has the same S3 keys, so it would take and delete the real
instance's mail. Before its first start, block the test machine's outbound network. Then restore the **whole** backup
with `instance.db`, which holds receiving, and never release that hold. A plain copy of the data directory has no
hold, and neither does an `instance.db` beside a single restored project.

#### Messages and what to do

**Check connection** answers about the connection first, then about the scan of S3 and what is outstanding. You need the
last three for [turning the inbox off](#messages-and-what-to-do):

| Answer | What to do |
|---|---|
| S3 listed the bucket and read an object successfully. | Nothing |
| S3 listed the prefix but found no mail to test read access. If it looks empty, check the prefix (for example inbound/). | Normal while no message waits or is kept. If you expected mail, compare the prefix with the rule's |
| Leave Message encryption off in the SES receipt rule. Use the S3 bucket’s server-side encryption. | An encrypted message arrived. Turn Message encryption off in the rule. The answer stays while that message is on the waiting list |
| The listed object disappeared. Check the connection again. / An S3 listing is still in progress. Try again shortly. / Inbox settings changed. Check again. | Press it again |
| Use a dedicated S3 prefix ending in /, such as inbound/. … | Correct the prefix |
| S3 rejected the credentials. Check the access key ID and secret. | Enter both parts of the key again, or create a new key |
| Check the bucket region in S3, for example eu-west-1. | Correct the bucket region |
| S3 could not find the bucket. Check the bucket name, for example example-mail. | Correct the bucket name |
| Allow s3:ListBucket for the saved bucket and prefix. | Compare the IAM policy with step 3. `s3:ListBucket` is on the bucket itself, without `/inbound/*` |
| Allow s3:GetObject to read mail under this prefix. | The same, for the second statement |
| Could not reach S3. Check the region (for example eu-west-1) and network connection. / S3 did not respond in time. | Check outbound HTTPS and DNS on the server |
| Save the S3 bucket name first, for example example-mail. (or the region, or the key ID and secret) | Fill in the field and save before you check |
| All originals written to S3 before … UTC have been found. | Nothing. The time is always more than an hour behind. It says that the mail was found, not that it was delivered |
| No complete scan of S3 yet since the start or the last settings change. | Wait a few minutes and press it again. If it stays, look for `Could not sweep the S3 inbox` in the Logs |
| … outstanding in addition to the messages under Undelivered mail. | Nothing: this work is in progress. If the number does not go down, read the Logs |

**The instance Logs page** (`/_/admin/instance/logs`) and stderr. `<id>` is the message's SES ID, which is also its
object's name in the bucket:

| Line | What to do |
|---|---|
| `SES <id> has unrouted recipients.` | Decide about it under Undelivered mail |
| `SES <id> still needs processing after five attempts. Retrying.` | Press Check connection. Then check free disk space, and whether the project is held after a restore |
| `SES <id> was interrupted. Retrying after backoff.` | The server stopped while it handled the message. Nothing, unless it repeats |
| `… waited over seven days. SES IDs: <id>, …` | Act now: the lifecycle rule deletes it at 60 days. The line names up to three |
| `SES <id> could not be deleted from S3. Check s3:DeleteObject. Retrying.` or `SES <id> is overdue for removal from S3. …` | The mail is delivered. Compare the IAM policy with step 3 |
| `SES <id> repair failed. …` | The rest of the line says why. Release a held project, free disk space or press Check connection. Then press **Try again** at the message under Undelivered mail, or **Repair mail from S3** for all |
| `SES <id> stays in S3. Could not restore a missing copy. …`, `SES <id> stays in S3. Could not read the mailbox file. …` or `SES <id> Mailbox repair failed. …` | The same. The line says whether iglo.email tries again by itself or you have to press **Try again** at the message or **Repair mail from S3**. Lower neither the days to keep nor the 60 days until it works |
| `SES <id> repair failed. The original is missing from S3 …` | The original is gone. Copy the project's missing mail file from a [backup](#backups), or dismiss the warning |
| `No complete S3 inbox listing for seven days or more. …` | Act now: mail that iglo.email has not seen may be deleted by the lifecycle rule. Press Check connection |
| `SES <id> is encrypted. …` or `SES <id> stays in S3. Leave Message encryption off …` | Turn Message encryption off in the receipt rule, then ask the sender to send it again |
| `SES <id> stays in S3. No valid first mail header. …` | Look at the object in S3. If it is not mail, press **Delete original from S3**. If it is, follow "A message without a valid header" below this table |
| `SES <id> disappeared from S3 before delivery.` | Someone or the lifecycle rule deleted it. It is lost: ask the sender to send it again |
| `Could not sweep the S3 inbox. Check the connection in instance settings.` | Press Check connection |
| `Refused SES inbound notice. …` | The rest of the line names the setting to correct: raw delivery, the topic ARN, or the bucket and prefix. Each cause is logged at most once an hour |
| `Could not save an SES inbound notice.` | Check disk space. SNS tries again, and the message is still in S3 |
| `A push service refused a notification for device …` | On that device, turn notifications off and on again |

**A message without a valid header** can be put right by hand. The corrected copy is a **new** message for iglo.email: it knows neither when the
original arrived nor whom SES received it for, so it can't notice that an address changed hands since.

1. Download the object, and correct the copy so that it starts with a header line such as `From: …`.
2. **Before you upload it, check who will get it.** Look up every address in its To and Cc lines, and any other it was meant for, under **Settings > Mailboxes**, also
   the catch-all of the domain. **If one of them changed hands since the message arrived, don't upload it:** the new owner would get it without
   review. Keep the file and give it to the right person another way.
3. In the S3 console, upload it under `inbound/` with a **new** name of only ASCII letters, digits, `-` and `_`, at
   most 256 characters, for example `inbound/recovered-20261223-1`. **No file extension:** iglo.email ignores
   `corrected.eml` without a warning. It also ignores a name that it already knows.
4. Wait about 75 minutes and find the message in the app. If it waits under **Settings > Undelivered mail**, deliver it
   from there.
5. Only when you have opened it there, press **Delete original from S3** on the warning.

**Nothing arrives.** Check in this order:

1. `dig +short MX example.com` shows only the SES host of the receiving region.
2. The rule set is active, the rule is enabled, and its recipient conditions include the domain. If not, SES
   refuses the mail and the sender gets a bounce. If the sender got one although all of this is right, look for
   another rule that bounces, an IP address filter (step 1) or an old MTA-STS policy (step 7).
3. Look under `inbound/` for the new message. If it is there, SES works. Objects of delivered mail are normal while you
   keep originals: the Projects page counts them. If the new one is there but not in the app, not under
   Undelivered mail and not in that count, its notice did not arrive. In SNS, check that the
   subscription is confirmed, raw delivery is off and the endpoint is right. A `404` in the delivery log means
   that receiving is off. A `400` is explained by a `Refused SES inbound notice.` line in the instance Logs. SNS
   does not retry either one. The sweep collects that mail once the settings are right.

**An import that stopped** names its reason. Starting it again is always safe and continues where it ended:

| Reason | What to do |
|---|---|
| Check the project URL and make sure the inbox is turned on. | Correct `--url`, or turn on `inbox.enabled` |
| Check IGLO_API_TOKEN (name:token) and the project URL. / Grant inbox:manage to the API user. / … grant inbox:get for address lookup. | Correct the token, or the API user's role |
| Mailbox not found. Check --mailbox and the project URL. | Give an address of a mailbox in the project of `--url` |
| Use a host name or IP address for --host and supply the port separately with --port. | Take the port out of `--host` |
| An import is already running. … | One runs at a time in a project. Wait for it |
| Inbox turned off. Turn it on and run the import again. / Import status is unavailable. … | Someone turned `inbox.enabled` off. Turn it on and run the same command |
| interrupted; run it again | The server restarted. Run the same command |
| IMAP authentication failed | Check `--user`, the app password and that IMAP is on |
| IMAP login temporarily unavailable. Try again later. | The old host limits logins. Try again later |
| IMAP address refused | `--host` points to a private address |
| IMAP connection failed | Check `--host` and `--port`. The server must offer TLS with a valid certificate |
| No selectable IMAP folders | Allow at least one folder over IMAP in the old account |
| Some folders could not be imported / IMAP stopped after … / Remaining messages deferred … | Run it again. The folders and messages are named above the reason |
| Message exceeds 40 MiB | Only that message is left out. Keep it as a file ([step 7](#7-move-the-real-domain), point 8) |
| Local delivery or storage failed. Check storage and run the import again. | Check free disk space |

These are the texts of the command. The app gives the same reasons in its own words and says what to do. There you
may type the port together with the server name.

**A sent message** can show one of these:

| In the conversation | What to do |
|---|---|
| This message wasn't sent | Nobody got it. Fix the reason shown, then Send again |
| We don't know if this message was sent | Ask the recipient before you press Send again anyway: they may have it. iglo.email never repeats it by itself |
| This message didn't reach everyone | It bounced for the people listed. Correct the address |
| One person didn't get this message | The mail server refused that address. The others got it |

A refusal that says mail to an address bounced earlier, or that it reported spam, can be overruled with an
"allow" rule under Subscribers > Address rules. A person who left your newsletter can still be answered.

**Turning it off.** Keep this order:

1. Point the MX elsewhere, and check that mail arrives there. Change nothing else yet: some servers keep the old MX much
   longer than its TTL.
2. Leave the receipt rule, the bucket, the topic and the settings on **for two more weeks**, and until nothing new has
   come this way for a week and **Settings > Undelivered mail** is empty.
3. Disable the receipt rule, and note the time. SES then refuses mail that still comes, so its sender finds out.
4. **Leave the bucket, its policy, the topic, the subscription and the access key as they are for two full days.** SES
   finishes what it accepted before, and tries for up to 36 hours to store a message.
5. Then check all of this:
   - In the instance settings, **Inbox** tab, **Check connection** says "All originals written to S3 before … UTC have been
     found.", with a time **later than the end of the two days**. The time is in UTC, so convert yours first. It is always
     more than an hour behind. "No complete scan of S3 yet since the start or the last settings change." means: wait.
   - It also says "0 outstanding in addition to the messages under Undelivered mail."
   - **Settings > Undelivered mail** is empty.
   - In CloudWatch, in the receiving region, under Metrics > All metrics > SES, neither **Receipt Rule Metrics** for your
     rule nor **Receipt Rule Set Metrics** for its set show `PublishFailure` or `PublishExpired` since you noted the time.
     If one does, read [SES could not store a message](#10-every-day), and start the two days again after the last one.
6. If originals are kept in S3 and you want them gone now, set the days to keep to `0` and wait until the Projects page no
   longer counts any. Otherwise the lifecycle rule deletes them.
7. Turn off `inbox.enabled`.
8. Only now delete the subscription, the topic, the access key, the bucket or its policy, if you want to.

**If you turn the setting off sooner, you can lose mail without a warning.** What still waits, and what SES still
stores there, stays in the bucket. Nobody fetches it, and the app and the Projects page no longer
show it. The lifecycle rule deletes it 60 days after it arrived. Until then, turning the setting on again brings it in.

While the setting is off, the app and the
inbox API answer `404` (only **Check connection** in the instance settings still works), a running import stops and notifications not sent yet are dropped. Stored mail stays on the disk and in backups, and is there again
when you turn the setting on. Do not change the bucket or the prefix while messages wait or are kept: they are fetched and deleted only with
the settings they arrived under. After a change of the rule, SES can still store mail in the old place for 36 hours.

### Connect an AI agent to the inbox

An agent (Claude Code or another MCP client) can find and read mail and save drafts. It can't send or delete mail: you look at the draft
in the Inbox and press Send. One token covers every mailbox and project. It needs the shared Inbox, so a server
that still keeps mail per project doesn't have it.

1. In the Inbox open **Settings**, then **AI agents** (`/_/inbox/_/settings/agents` on the instance host).
2. Type a name that says where the token will be used and press **Create token**. Use one token per machine, so you can
   revoke one without the others.
3. Copy the token. It is shown once, and the server keeps only its hash.
4. Connect the client over Streamable HTTP:

```sh
claude mcp add --scope user --transport http iglo-inbox https://<instance-host>/api/instance/inbox/mcp --header "Authorization: Bearer <token>"
```

**To revoke a token,** press **Revoke** next to it. It stops working at once. Changing the administrator's password
doesn't revoke tokens. The list shows when each was last used, to the hour. A backup contains the hashes, so restoring one
also restores the tokens it had: check the list afterwards.

**What the agent sees and changes:**

- It reads all mail, including mail that belongs to no project. Give a token only to a client you trust with that.
- Reading doesn't mark mail as read. The agent can mark it read or unread, archive it and move it back to the inbox.
- A draft it saves is an ordinary draft: it appears in Drafts and in the conversation. If a reply to the same message is
  already being written, the agent is told to use that draft instead of starting another.
- Attachments up to 1 MiB can be read. Larger ones are opened in the Inbox.
- Text in mail can try to give an agent orders. The server marks it as data, but don't let an agent act elsewhere on what a message says
  without looking.

| Answer | Meaning |
| --- | --- |
| 401 | The token is missing, mistyped or revoked. |
| 403 | A browser page on another site sent the request. |
| 404 | The inbox is off, mail is still kept per project, or this isn't the instance host. |
| 405 | The client used GET. Choose the Streamable HTTP transport, not SSE. |

### API access to the inbox

The app needs no token. For a script or an agent that works on **one project**, create an API user on that
project ([API user for an app integration](#api-user-for-an-app-integration)) with a role that has only what it
needs. No role but the built-in Super Admin has these permissions until you add them.

| Permission | Allows, under `/api/inbox` on the project's host |
|---|---|
| `inbox:get` | Reading mailboxes, conversations, attachments and contacts |
| `inbox:send` | Drafts, sending, and marking or moving conversations |
| `inbox:manage` | Changing a mailbox's name and signature, deleting mailboxes and conversations for good, imports |

For one mailbox, take its UUID from `GET /api/inbox/mailboxes` and use
`GET /api/inbox/threads?mailbox=<uuid>`. Add `&identity=sales%2Bvip%40example.org` for exactly
`sales+vip@example.org` (encode a literal `+` as `%2B`), or `&identity=%40example.org` for that
domain without subdomains. Both forms require `mailbox`. Omit `identity` to clear the filter.

A token sees private correspondence, so treat it like a password. No project token can add a mailbox or
add or change an address, because it could take over another project's address. Only the
instance admin does that, in the app. **Deleting a mailbox does change where later mail goes:** a token with `inbox:manage` can do it, and mail to its
addresses then goes to the catch-all of the domain, which can belong to another project, or waits for you. The instance settings refuse API tokens too.

#### Import one EML file

Use this when only part of an export belongs in a mailbox. Extract and select the original files
locally. Check the target project and mailbox before uploading. The server stores each file in the
mailbox you name, even if none of its headers name that address. It does no filtering or discovery.

With the inbox enabled, use a project API user with `inbox:manage`. Get the existing mailbox UUID
from `GET /api/inbox/mailboxes` with `inbox:get` if needed. Send one nonempty file of at most
40 MiB per request. This example prompts for the API token as the password.

```sh
box=11111111-2222-4333-8444-555555555555
curl --fail-with-body --user importer --header 'Content-Type: message/rfc822' \
  --data-binary @selected.eml \
  "https://project.example.test/api/inbox/import/eml?mailbox=$box&direction=inbound&folder=inbox&read=false&starred=true&received_at=2024-01-11T12:00:00Z"
```

Supply each query parameter once. Use `direction=inbound` for received mail and `direction=outbound`
for historical Sent mail. Choose `folder=inbox` or `folder=archive` (usually archive for Sent).
Conversations follow normal threading rules. Both `read` and `starred` take `true` or `false`.
Only `received_at` is optional. Give it in UTC with seconds or milliseconds and a trailing `Z`.
It defaults to import time. As with IMAP, the message's own Date wins if it falls between 1970
and one day after that receipt time.

A 200 response contains `data.message` and `data.thread` (UUIDs) and `data.duplicate` (boolean).
If a response is lost, repeat the request. A duplicate in the same mailbox, including a match
from IMAP, returns the existing IDs and leaves the stored copy and flags unchanged. A permanently
deleted match returns 409 and stays deleted. Errors use the usual `message` and `code` fields.

##### Preflight a selected EML as the instance owner

With the shared Inbox enabled, sign in as the instance administrator. Open **Inbox → Settings →
Import mail → Import selected EML files** and choose the destination mailbox. Select one or more
originals of up to 40 MiB each. Without a metadata file, the selected direction, folder, read and
starred flags apply to every original. The normal message date rule applies.

For mixed selections choose a local JSON file containing one record per original. Each record must
have exactly these fields. Replace the illustrative digest and size with the lowercase SHA-256 and
byte count of the exact file. Filenames and order do not matter.

```json
[
  {
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "size": 1234,
    "direction": "inbound",
    "folder": "inbox",
    "read": false,
    "starred": true,
    "received_at": "2024-01-11T12:00:00Z"
  }
]
```

Choose **Preflight files**. The browser checks the entire selection locally, then uploads one
original at a time for verification. The JSON file stays on the device. Review the mailbox and
counts, then choose **Import** to submit the checked originals. The browser keeps no persistent
copy. After an interruption, check the selection again and retry. Existing copies keep their
flags. A matching record supplies import metadata only and grants no project access.

**HTTP clients**

This workflow requires the staged shared Inbox generation. Use the primary origin, the instance
administrator session cookie and its `X-CSRF-Token`. Read the current `X-Inbox-Revision` from
the owner Inbox view. Both steps use `POST /api/instance/inbox/import/eml`, the same
`message/rfc822` bytes and the same mailbox, flags, direction, folder and optional receipt
time as above. Include `revision` in the query on both requests.

1. Add `dry_run=true`. Inspect `data.messages`, `bytes`, `owner_only`, `proven`, `replays`
   and `deleted` in the no-store response. Keep `data.checkpoint` private. This step checks
   provenance and exact replay and deletion keys without creating a job, message or file.
   The counts describe the submitted source. Semantic duplicates and deletion matches are
   checked during delivery. An existing unclassified copy stays owner-only on replay.
2. To apply, replace `dry_run=true` with `dry_run=false` and send the returned value in
   `X-Inbox-Import-Checkpoint`. Never put it in a URL or logs. A missing or malformed header
   returns 400. A changed original, selection, proof or domain revision returns 409. Refresh
   the view and preflight again after a change. For a lost response, retry the same checked
   request. A successful response has the usual UUIDs and duplicate flag.

Omitting both the mode and header retains direct import. Project mounts reject the owner-only
options even for proven mail. The [source verification rules](design/instance-import-adapters.md)
apply to both steps. No header from the original message proves a local domain.

Expect 400 for an empty body or invalid parameters, 403 for denied access, 404 for a missing
mailbox or disabled inbox, 413 above the limit and 415 for the wrong media type. Upload serially.
On 429 or 503, wait for `Retry-After` before retrying.

Each body is treated as one message. ZIP files, mailbox archives and multipart upload forms are
unsupported. As with IMAP, a malformed message can be kept with its original and a parse warning.
This synchronous import creates no job, sends no mail, fires no webhooks and queues no push
notification. It supplies no trusted delivery address or sender authentication result.

### AWS and provider references

Checked 2026-12-22 and 2026-12-23:

- Regions with email receiving, and their MX hosts: <https://docs.aws.amazon.com/general/latest/gr/ses.html#ses_inbound_endpoints>
- MX record: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html>
- Receipt rules: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-receipt-rules-console-walkthrough.html>
- Deliver to S3 action, and message encryption: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html>
- Bounce and complaint notices of one identity, and the topic policy: <https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html>
- Bucket and topic policies: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-permissions.html>
- Receiving quotas: <https://docs.aws.amazon.com/ses/latest/dg/quotas.html>
- Rule order, conditions and IP address filters: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-concepts.html>
- SNS action and its 150 KB limit: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-sns.html>
- Bounce action: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-bounce.html>
- Lambda action: <https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-lambda.html>
- Pending SNS subscriptions: <https://docs.aws.amazon.com/sns/latest/dg/sns-delete-subscription-topic.html>
- TLS reports: <https://datatracker.ietf.org/doc/html/rfc8460#section-3>
- MTA-STS policy changes: <https://datatracker.ietf.org/doc/html/rfc8461#section-8.1>
- SNS HTTPS retries: <https://docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html>
- S3 lifecycle expiry: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html>
- Zoho MX records, for a rollback: <https://www.zoho.com/mail/help/adminconsole/configure-email-delivery.html>
- Web Push for Home Screen apps: <https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/>

## Uploads

Rules from [D64](design/09-decisions.md#d64-the-upload-directory-is-a-fixed-boundary-inside-the-data-directory):

- Uploads belong to a project. `upload.filesystem.upload_path` (a project setting, `uploads` by
  default) resolves inside the project's directory, `projects/<slug>/`, and its real path must be a
  directory inside that directory, with every symlink resolved. For other storage, mount it at that
  directory.
- A refused directory stops media and nothing else. The reason is logged at startup and shown in
  the API error, and campaigns with media pause.
- A mounted upload directory is often owned by root, so after mounting it, the service user must own
  it: run `chown iglo-email:iglo-email /var/lib/iglo.email/projects/main/uploads` as root (or that
  project's directory). Until then an upload
  fails with `500`, and the log shows `EACCES` on `mkdir`. On 2026-11-09 a file uploaded into a
  bind-mounted directory was served before and after `systemctl restart`, once the directory was
  owned by the service user.
- Only a file with a `media` row of that exact name is served.
- The path cannot change while any media row exists. To move media, delete it first.
- A crash can leave a file with no row. It is never served and is safe to delete or keep.

## Backups

```sh
runuser -u iglo-email -- iglo.email backup --data-dir /var/lib/iglo.email \
  --output /var/backups/iglo.email/monday
runuser -u iglo-email -- iglo.email backup --verify /var/backups/iglo.email/monday
```

Run it as the service user, while the server runs or while it is stopped: files in the backup keep
that owner through a restore. Missing parent folders of `--output` are created, mode 0700; the
nearest one that exists must be writable by that user, as [Install](#install) sets up. A refused
backup leaves no folder it made and keeps every folder that existed. A failed one does the same: it
removes exactly the folders it made, and only while they are empty. With no `--output` the backup
goes to `backups/iglo-email-<time>` in the data directory. That is not off-site, so copy it away.
`--force` replaces an earlier backup, and only something that looks like one: never another
directory or the data directory, and it checks what it actually moved. Without it, an existing
path is refused, also one that appears while the backup runs: publishing is one rename, which
refuses a directory holding anything and a file, so of two overlapping backups to one path the
second to finish exits nonzero and the first stays. An empty directory that appears in that moment
is replaced, which loses nothing.

A backup holds `instance.db` and every registered project, in a directory shaped like the data
directory (D158). `instance.db` is the instance settings, SMTP and SES included, the admin account
and the project registry:

```text
monday/                      mode 0700
  instance.db                mode 0600, the snapshot, with the restore hold in it
  iglo-email-backup.json     mode 0600, the projects it holds, as the registry names them
  inbox/                     mode 0700, only when instance mail has files, each file mode 0600
  projects/                  mode 0700
    main/                    mode 0700, one project's backup, as below
    newsletter/
```

`--project <slug>` backs up that project only, in a directory shaped like `projects/<slug>/`. A
project's directory in a whole backup is the same:

```sh
runuser -u iglo-email -- iglo.email backup --data-dir /var/lib/iglo.email \
  --project newsletter --output /var/backups/iglo.email/newsletter-monday
```

```text
newsletter-monday/         mode 0700
  iglo-email.db            mode 0600, the snapshot, with the restore hold in it
  iglo-email-backup.json   mode 0600, the project slug and relative upload directory
  uploads/                 mode 0700, copies of the uploaded files, each mode 0600
  inbox/                   mode 0700 when mail is present, each file mode 0600
```

An unknown slug exits nonzero and writes nothing. Every database is snapshotted and checked inside
the one partial directory described under **Failure**, and the backup is published only when all of
them pass: a failure on any database leaves no backup at the final name. A project created or
deleted while the backup runs fails it with "The registered projects changed while the backup
ran; run it again", whichever step met the change first; run it again. The registry is read again
just before the backup is published, so a project deleted after its files were copied fails it too.
A `--project <slug>` backup whose project is deleted while it runs fails with "Project <slug> was
deleted while the backup ran". When a step failed while the projects
changed, its error follows on a second line, `Cause: …`: if it is not about the project that
changed (a full disk, a failed integrity check), the rerun will meet it too. When no step failed and
only the final comparison of the registry found the change, the message stays one line. `--verify` prints each
database under its place and ends with one `Integrity:` line for the whole backup. It reads nothing
outside the backup: it refuses a manifest that names anything but a project slug, a manifest over
1 MiB (before reading it whole), an upload path leading out of the backup, and a symlink anywhere
in the backup, which `backup` never writes. It also refuses a FIFO, socket or device anywhere in
the backup, given as the snapshot, or beside a bare snapshot as its `-journal`, `-wal` or `-shm`
file, rather than wait on it. The path you give it may itself be a symlink to a backup; a path
that names nothing on disk, such as `/dev/stdin` on a pipe, is "No backup at …". These checks
come before SQLite opens the files, which it opens by name. A database with no schema (an empty
file, given bare, as a project's backup or inside a whole backup), one that lacks the settings
table its schema version has, a whole backup whose `projects/<slug>` is a file rather than a
directory, and a whole backup whose `instance.db` has no `projects` table are each refused by
name as not a backup. A bare `.db` file is read as `instance.db` when its schema is one (it has
the `projects` table and no `subscribers` table): it is checked against the instance schema
version, and printed with the instance hold and no `Uploads:` line. `--verify` is for a backup that nothing
changes while it runs (a backup `backup` published, or one copied or unpacked beforehand), not for
files another process could swap meanwhile. The output may not be
`<data-dir>/projects/` or inside it, where the projects are read from, or at
`<data-dir>/instance.db`: those are refused before anything is written, `--force` or not.

If the upload directory is reached through a symlink inside the data directory, which D64 allows,
the backup holds the real directory and its `upload_path` names it. The symlink is not kept and is
not needed after a restore.

**It holds everything the data directory does:** SMTP passwords, API tokens, password hashes,
secrets and personal data, in the clear. That is why it has these modes. Keep them, and encrypt
anything that leaves the host. A deletion or wipe of a subscriber does not reach backups already
taken, so keep them only as long as your privacy policy says.

**How it works.** `backup` is a separate process that opens the database with
`SQLITE_OPEN_READONLY` and runs `VACUUM INTO`, which needs only a read transaction on the source.
It takes no write lock, the server keeps committing, and the snapshot is exactly the committed
state when it began. This is safe beside a running server for the reason D62's read helpers are:
WAL mode allows readers in other processes, and a read-only connection cannot change the database
file, take a lease or send anything, so the one-server rule is untouched. It cannot use
`query_only`, as those helpers do, because that also refuses the writes to the output file. A
short-lived helper syncs the output while it is written: that keeps the disk flush from holding the
server's commits, which one flush at the end did for up to 1.9 s.

**Checkpoints and disk.** While the snapshot runs, a checkpoint cannot pass it, so the WAL grows
with the writes of that time. It was 7.5 MiB at about 80 writes a second, and the WAL is reused
afterwards. The WAL file keeps its size until the server stops. `backup` needs room for the live
pages of the database, uploads and mail files, about the size of the data directory. It checks this first
and refuses if there is too little.

**Failure.** The backup is built in `.iglo-email-backup-partial-<random>` beside its destination,
synced, checked with `PRAGMA integrity_check` and renamed. A failed backup exits nonzero and removes
that directory, and any parent folder it created for it. A folder is removed only if it is still the
one the backup made and is empty: a folder another process has started using is kept without a
warning. If a folder on the output's path is renamed or replaced while the backup runs, the backup
is refused as changed meanwhile and does not search for its partial directory: the warning gives
the path the partial was last made at, and it is left for you to remove. A step after the final
rename is not undone, and the cleanup does not run over the backup. A failed sync of the output's
folder exits nonzero: the backup is in place, but it may not survive a crash. The message names the
replaced backup, if any, which is kept beside the new one, and says to check the new one with
`--verify`. Keep the replaced backup until the new one has been verified. A failure to remove the
replaced backup is a warning, and the next `backup` there reports it. A killed backup leaves its
partial directory, and nothing at the final name, so a retry of the same `--output` works.
`--verify` refuses it, and it can never be mistaken for a backup. A kill after the final rename,
before the command reports success, leaves a complete backup at that name: check it with `--verify`
before you retry, since a retry refuses the existing destination. The next `backup` in that place
warns about it and does not delete it, as it could be running. When none is running, remove it:

```sh
rm -rf /var/backups/iglo.email/.iglo-email-backup-partial-*
```

A `--force` run killed while publishing can leave the old backup as
`.iglo-email-backup-replaced-<random>`, with nothing at the final name. The next `backup` there
warns about that too. Move it back, or remove it once the new backup is verified.

**Mail.** Each run copies the sources and attachments referenced by each project snapshot.
A purge that removes a file before it can be copied makes the command take a newer snapshot of
that project. A file still referenced by the live database must be present. Once the file set
is complete, the command syncs many files at a time before publication, as many as the host has
CPU threads and at most 32, so a small host takes longer. Both backup and
`--verify` check every source and attachment against its SHA-256 in the project database.
Missing or altered mail stops the command. The error names the project, the file under
`inbox/` and the conversation at `/_/inbox/<slug>/t/<thread-uuid>`. While a whole backup is
blocked, use `backup --project <slug>` for each healthy project. That leaves `instance.db`
(the admin account, instance settings and project registry) without a new backup, so repair the
file soon and take a whole backup.

If the live file is missing or damaged, verify an earlier backup of that project. Stop the
server and copy the named file from that backup to the same path under `projects/<slug>/`
with `install -o iglo-email -g iglo-email -m 0600`. Run a fresh backup and verify it before
restarting. If only the backup copy is damaged, take a fresh backup from the healthy server.
If no good copy exists, the last resort is to open the reported conversation in the inbox,
move it to trash and delete it permanently. This loses the entire conversation and its
attachments. Moving it to trash alone keeps the references. Retry the backup after deletion.

After you restore a backup, received mail can also come from S3: see
[Restoring a backup](#restoring-a-backup) in the inbox guide.

A bare database check covers no files. Older backups made before
the inbox existed still work.

**Media.** The database is copied first and the files after it. An upload that lands in between
is a file with no row, which nothing serves. A file deleted in between is a row with no file:
`backup` and `--verify` name it on stderr and exit 0. It behaves as a missing attachment does
anywhere: a 404 at its URL, and a campaign that attaches it pauses. An upload in progress and the
file of a running import are not included, and neither are the `backups` directory or subdirectories
and symlinks in the upload directory, which uploads never create.

### Nightly schedule

If the instance receives mail, what arrived since the last off-site backup is lost with the disk, unless its
original is still kept in S3. Sent mail always is: choose the interval with [that risk](#backups-and-the-mail-you-can-lose) in mind.

The script keeps 14 full directories and 14 compressed archives. With the
[measured mailbox](perf/B192-inbox.md#backup-and-verification-b192h), the directories alone
take about 44 GiB. Already compressed mail may save little in a tarball, so budget about
89 GiB for both sets and space for another directory and archive before pruning. Measure
your own archives and allow for growth.

Run this script from the service user's cron or a systemd timer:

```sh
#!/bin/sh
set -eu
root=/var/backups/iglo.email
name="iglo-email-$(date -u +%Y-%m-%dT%H-%M-%SZ)"
iglo.email backup --data-dir /var/lib/iglo.email --output "$root/$name"
iglo.email backup --verify "$root/$name"
umask 077
tar -C "$root" -czf "$root/$name.tar.gz" "$name"
find "$root" -mindepth 1 -maxdepth 1 -name 'iglo-email-*' -mtime +13 -exec rm -rf {} +
```

```cron
# /etc/cron.d/iglo-email
20 3 * * * iglo-email /usr/local/bin/iglo-email-nightly
```

Then send `$name.tar.gz` off-site, encrypted, with the tool you already use. A cron job's failure
needs to reach someone: the script exits nonzero on any failed step.

## Restore

Restoring goes back to the moment of the snapshot, and this matters more for email than for most
data:

- Anyone who unsubscribed after the snapshot is subscribed again, and subscribers added since are
  gone.
- Marketing is at-most-once only within one database history. Messages sent after the snapshot
  are not on record, so a campaign, a queued message or a sequence step would send them again.

**If the instance receives mail, read [Restoring a backup](#restoring-a-backup) in the inbox guide first.** Before you stop
the server to restore one project, set **Days to keep delivered mail in S3** to `30`. Otherwise originals that could
bring back newer mail can be deleted.

So every database in a backup carries a **hold**, written into it. A server started on it sends
nothing until you release it, however the files were copied. There is no step to remember. The hold
is per database (D158):

- A restored **project** database holds that project's sending only. The other projects send.
- A restored **`instance.db`** holds sending in every project until it is released, since its
  SMTP, SES and rate settings and its registry are those of the snapshot.

**Staged instance mail.** When offline migration has assigned an Inbox generation,
restore the entire verified backup to a fresh sibling directory with the server stopped.
Keep the root manifest, `instance.db`, root `inbox/` when present, and all registered
project directories together. Run `backup --verify` on the staged directory before
opening any database. It checks the generation, a combined SHA-256 of the database
snapshots, holds, file hashes, attachment lengths and decompressed message sizes.
Keep an independently trusted backup copy. The manifest detects accidental mixing
and does not authenticate the backup. Preserve the old directory and switch the
entire directory together. Only start a version that supports the staged generation.
Reconcile deliveries before releasing holds. A project-only backup contains no
instance mail, and a bare instance database cannot recover it.

Restore one project from a whole backup's `projects/<slug>/` or from a `--project` backup.
Allow room on the data disk for the original and the staged copy, plus a third copy if
the backup is on the same disk.

```sh
systemctl stop iglo.email
runuser -u iglo-email -- iglo.email backup --verify /var/backups/iglo.email/monday
cp -a /var/backups/iglo.email/monday/projects/main /var/lib/iglo.email/main.restoring
sync
runuser -u iglo-email -- iglo.email backup --verify /var/lib/iglo.email/main.restoring
mv /var/lib/iglo.email/projects/main /var/lib/iglo.email.main.before-restore
mv /var/lib/iglo.email/main.restoring /var/lib/iglo.email/projects/main
systemctl start iglo.email
curl -fsSi http://127.0.0.1:9000/health
```

Start with no `main.restoring` directory. If copying stops or verification fails, keep the
server stopped, discard the incomplete staging directory and repeat from the verified backup.
Keep the entire project together, including the inbox. Preserve the service
account ownership and restrict project directories to 0700 and files to 0600 before starting.
If interrupted between the moves, finish the second move or put the original directory back.

For a legacy instance without shared mail, the server reads `instance.db` alone, with no `-wal` or `-shm` beside it.

```sh
systemctl stop iglo.email
mkdir /var/lib/iglo.email.instance.before-restore
mv /var/lib/iglo.email/instance.db* /var/lib/iglo.email.instance.before-restore/
cp -a /var/backups/iglo.email/monday/instance.db /var/lib/iglo.email/instance.db
systemctl start iglo.email
```

To restore everything, do both, for every project the backup holds. The registry in a restored
`instance.db` is the snapshot's: a project created since is not served (the start names its
directory), and a project deleted since is registered again: restore its directory from the same
backup.

Keep `backups/deleted/` when you restore an older `instance.db`. `instance.db` records that the
instance has had more than one project ([Amazon SES bounces](#amazon-ses-bounces)),
and an `instance.db` from before the second project or the first delete has no such record; the
deleted projects' snapshots there restore it at the next start. Without both, a late bounce of a
deleted project's mail can act on a subscriber of the same address in the project that is left.

`--verify` prints `Hold: held since <time>` for each held database. `/health` on a held project's
host answers `200` and its usual body, with an `X-Iglo-Email-Hold: <time>` header, and its admin
shows the reason on every page.

**The admin account** lives in `instance.db` (B140). A restored project's copy of the admin follows
the instance's account at the next start, so its password is the current one. A restored
`instance.db` brings back the admin credentials of its snapshot, which every project's copy then
follows.

**While held.** The admin and the API can be read, and paused or cancelled work stays so. Public
unsubscribe, opt-out and preference pages work, and so do bounce webhooks, because a person's
refusal must always land. Nothing leaves:

- Campaigns, scheduled ones too, do not start or continue. Their status stays as it was.
- Queued marketing and transactional mail stays `queued`, and no row is marked failed. A row the
  snapshot caught mid-send becomes `unknown` on start, as after any crash, and is not retried.
- Sequences take no steps, and outbound webhooks are not delivered.
- A request that would send now gets a 503 that says why: `POST /api/tx`, resends, test sends,
  starting or scheduling a campaign, SMTP tests, sequence test runs, the opt-in resend, a public
  data export and the [password reset](#locked-out-of-a-restored-install). An `async` `POST /api/tx`, opt-in mail from a signup and
  webhook events queue and wait.
- Events (`POST /api/subscriber-events` and its batch) are recorded and answer `200`, as an `async`
  send queues (D138). The sequence a recorded event starts waits with the rest of the scheduler, and
  a list it grants takes effect at once, so a campaign to that list waits for the release, when
  consent is checked again. Their answers carry no `held`, so an app that posts events keeps its facts
  while the restore is reviewed.

**What a hold does not do.** It does not recover a lost unsubscribe. A person who opted out in
the app after the snapshot may be on no provider's list at all. Before releasing, look for what
happened since, in this order:

1. The newer database, with its WAL, in the `.before-restore` directories set aside above, if they survived.
2. A consumer of the `subscriber.unsubscribed` webhook, or anything else that kept these events.
3. Your provider's own suppressions, bounces and complaints.

Put each one back through the public unsubscribe link, the admin or the API, which work during the
hold. Then compare what was sent with what is queued, and pause or cancel what must not repeat.

If none of those records survives, keep marketing to the restored audience off: stay held, or
release only after every campaign and marketing sequence is paused and the audience has been
reconciled or has consented again. Stale consent is not consent.

**Release** is one command per database on a stopped server. It is refused without the flag, and
while anything has the data directory open. It records the time, and `--verify` then prints
`Hold: released at <time>`. `--project <slug>` releases that project's database; without it the
command releases `instance.db`'s hold:

```sh
systemctl stop iglo.email
runuser -u iglo-email -- iglo.email backup --release-hold --consent-reconciled \
  --data-dir /var/lib/iglo.email --project main || [ $? -eq 3 ]
runuser -u iglo-email -- iglo.email backup --release-hold --consent-reconciled \
  --data-dir /var/lib/iglo.email
systemctl start iglo.email
```

Each run prints `Hold released on project main at <time>` (or `on instance.db`), or `No hold on …`,
then what is still held: `instance.db is still held, which holds every project`, `Still held:
project a, …`, or `Nothing is held; sending starts with the server`. Releasing a project does not
release `instance.db`, and releasing `instance.db` does not release a restored project: while
either is held, that project sends nothing. The exit code says the same to a script: 0 when nothing
is held afterwards, 3 when the run worked but a database is still held (the first command above
exits 3 while `instance.db` is held), and 1 when it was refused or failed. So `|| [ $? -eq 3 ]`
lets a `set -e` script go on past every release but the last, still stopping on a 1, and the
last command's code says whether everything is released.

What is left then goes out: scheduled and running campaigns continue from the restored cursor,
queued mail is checked against current consent and sent, sequences catch up within their
`max_late`, and webhooks deliver. A recipient whose opt-out you did not put back gets mail, and one
who already received a campaign after the snapshot gets it again. That is what the flag states you
have dealt with.

A backup of a held install is held too, and keeps the original time. Upgrading keeps the hold.

### Locked out of a restored install

A restored database has the passwords and sessions of its snapshot, and a held install sends no
reset mail. If nobody can log in to do the review above, set a password locally. Do not release
the hold for this: that starts what you have not reviewed yet.

```sh
systemctl stop iglo.email
read -rs password
printf '%s\n' "$password" | runuser -u iglo-email -- iglo.email reset-password \
  --data-dir /var/lib/iglo.email --user admin
unset password
systemctl start iglo.email
```

The password comes from stdin, so it never appears in a process list or in shell history; `printf`
is a shell builtin. It follows the same rule as everywhere else, 8 to 2000 bytes. The command
refuses while anything has the database open, and refuses a disabled account, an API user and one
with password login off.

It changes that one account: the hold stays, and all of the user's sessions end. With the admin's
name it changes the admin account in `instance.db` and its copy in every project, and ends the
admin's sessions everywhere, the instance's included. A second factor
stays required, so a user with TOTP gets the challenge after the new password. Control of the
machine does not replace the device. The command works the same on an install with no hold.

### A user lost their TOTP device

No admin screen clears another user's second factor. With the server stopped, turn it off for that
user:

```sh
systemctl stop iglo.email
runuser -u iglo-email -- iglo.email reset-totp --data-dir /var/lib/iglo.email --user alice
systemctl start iglo.email
```

All of the user's sessions end, and they log in with their password alone and can enroll a new
device. The command refuses while anything has the database open. It does not change the password,
and the restore hold stays as it is. TOTP is also dropped when an admin turns a user's password
login off or converts the user to an API user, so an old key never comes back.

### Restore details

- **From an archive,** first unpack it with `tar -xzf` and verify what came out.
- **Whole directories only.** Restore a project as its whole directory under `projects/<slug>/`,
  and `instance.db` alone, as above; keep the lock where it is. A new database beside an old
  `iglo-email.db-wal` or `instance.db-wal` is corrupted by it, which is why the commands move the
  old files aside first.
- **The admin after a project restore.** The admin's password and TOTP come from `instance.db`: the
  next start writes them into the restored project's copy of the admin, so they are the instance
  account's, not the snapshot's. A TOTP device enrolled only in the restored data no longer works;
  enroll it again on the Account page.
- **On a new host,** restore the whole backup: `instance.db` and every `projects/<slug>/`, into an
  empty data directory, then start. A project needs a registry row to be served: `projects/main/`
  alone in a new data directory is accepted only for a held project backup with no `instance.db`.
  It is registered as the primary before admin setup, so a failed admin setup can be retried.
  Other project directories without `instance.db` stop startup. Restore the matching instance backup.
  With an existing registry, unregistered directories are reported and stay offline. For a single
  project on another host, create the project on the Projects page with
  its slug and hostname and then replace its directory, as for a [deleted project](#projects).
- **Uploads.** If a project's upload directory is a mount, restore into it with
  `cp -a monday/projects/<slug>/uploads/. <mount>/`. The extra `iglo-email-backup.json` in a
  restored directory is harmless. If `upload_path` is absolute and the data directory moved, media
  is refused until the path is right again.
- **A backup from a release before projects** (one `iglo-email.db` with its uploads) is restored
  into `projects/main/` of a new data directory, as the start's refusal message says. It is held,
  as every backup is, and released with `--release-hold --consent-reconciled --project main`. Its migrations remove what are now instance settings (SMTP, the send rate,
  bounce processing and the others under [Settings](#settings-instance-and-project)) without moving
  them: set them again on the instance Settings page.

Executable and backup versions:

- A newer executable restores an older backup: `--verify` says it will migrate, and the first
  start takes a pre-migration snapshot in `backups/pre-migration/` and runs the migrations. The
  hold stays.
- An older executable refuses a newer backup. `--verify` exits nonzero, and `serve` exits with
  `Database version N is ahead of this executable`. Restore with that version or a newer one.
- An older executable does not back up a newer data directory: `backup` exits nonzero with
  `<file> has schema version N, ahead of this executable, which supports M: use a newer one`
  (`instance.db` and each project database by its own version) and writes nothing. Back up with
  the executable the server runs. `--release-hold` refuses an ahead or negative version the same way.

## Upgrades

**From 1.x (before projects) there is no upgrade.** The data directory layout changed, and a data
directory with `iglo-email.db` at its root is refused at start with nothing written
([Data directory](#data-directory)). Start the new release on an empty data directory and set the
instance up again. An old backup can be restored as the primary project
([Restore details](#restore-details)), with the instance settings entered again. It is held: once
reconciled, release it by its slug with the server stopped,
`iglo.email backup --release-hold --consent-reconciled --project main` (with `--data-dir` where
needed). Without `--project` the command releases only `instance.db`, says
`Still held: project main` and exits 3.

Between releases with projects:

1. Take and verify a backup.
2. Download and check the new release as in [Install](#install), or pull the new image tag as in
   [Docker](#docker).
3. Stop the server, replace the executable (or recreate the container on the same volume), start
   it.
4. Check `/health` and `iglo.email --version`.

This applies only to an install whose settings were never saved before the upgrade. On such an
install, the seeded placeholder passwords (`password`, on both seeded SMTP servers and on the seeded bounce
mailbox) are not carried over by the first full save of the settings page, so enter the real
passwords before that save. Any earlier save gave these items their uuids, and they keep their
passwords, so this note does not apply to them.

From this version, an SMTP server or bounce mailbox saved with auth `none` keeps no password, and so
does an SMTP server saved with an empty auth protocol, so switching it back to login needs the password
entered again. A bounce mailbox saved with an empty auth protocol keeps its password, as upstream's POP
login runs for it. A save that would give two SMTP servers, bounce mailboxes or messengers the same
uuid is refused with 400 and changes nothing. An install that already holds duplicate uuids (only
hand-made API calls could store them) gets 400 on every API settings save (`PUT /api/settings` or a
per-key update), until the settings page is saved once.

Upgrading from a release needs no action for `divided_by`: every release up to v1.4.1 refuses it at
save, as an unknown filter. Only an install that ran an untagged build of `main` from commit
`0d71ed88` (B135, #193) or later can hold a stored `divided_by`, and it divides as a decimal (D134).
After upgrading, such an install should search every stored Liquid field for `divided_by`: campaign
subjects, bodies, alternative bodies, sender addresses and headers; campaign templates; transactional
template bodies and subjects; and sequence step subject overrides. Where a whole number is needed, add
`, true`, which rounds down, so `-10 | divided_by: 4, true` is -3. Until then the match prints decimals.
A named argument such as `integer: true` is refused at save, so write `, true` instead. There is no
`floor` filter. See [D134](design/09-decisions.md#d134-liquid-authoring-bounded-filters-a-save-time-render-and-the-converters-names-lead-2026-11-22).

From the release that keeps project script off the instance host (D200), the primary project's
`appearance.public.custom_js` no longer runs on its own host (the root URL's) or on hosts no project
claims: `/public/custom.js` answers `200` with an empty script there, and the setting is kept as it
is. Its public URLs and every other page keep working; custom CSS is unchanged. A deployment that
needs custom JavaScript on its public pages serves them from a non-primary project, or from an extra
hostname of the primary project, where it runs as before. No instance cookie changes, so instance
sessions survive the upgrade.

From the same release (D201), only the instance admin writes a project's
`appearance.public.custom_css` and `appearance.public.custom_js` (Projects, **Edit**). Stored values
keep working as they are; a project user or API credential that wrote them through
`PUT /api/settings` now gets `403` naming the key, while a full settings write that leaves them out
or sends them unchanged still succeeds. Stored custom CSS keeps working. Stored public custom
JavaScript does not run until you review it: before the upgrade any project user with
`settings:manage` could write it, and a script on a project's public page can open that host's
sign-in page in a window of the same origin and read the admin password typed there. So the upgrade
marks every non-empty stored script as held back, and `/public/custom.js` answers an empty script on
every host while it is. On Projects, open each project's **Edit** dialog: a held-back script shows
a **Held back** line. Read the script, change or clear it if needed, and **Save**; the saved value is
then served (`PUT /api/instance/projects/<slug>/appearance` with `custom_js` does the same). The sign-in, two-factor,
forgot-password and reset pages no longer load custom CSS or JavaScript and show the bundled
favicon, so a sign-in page restyled through custom CSS looks plain. A script that changes the admin
account's password or email through a project's `PUT /api/profile` or `PUT /api/users/<id>` sends
`current_password`, and one that enrols its TOTP through `PUT /api/users/<id>/twofa` sends
`password`; other users' calls are unchanged.

From the release that pairs privacy actions (D126), the preference links of mail sent before the
upgrade change in three ways. A transactional mail sent before the upgrade has a manage link to a
placeholder path: opening it shows a page that lists only the subscriber's pending double opt-ins, with
no name field, so changing confirmed lists or the name from that mail is not possible. Recipients
who want to change their lists should use a newer mail, or contact the operator. A campaign's
manage and privacy forms work only for mail the campaign delivered, and a subscriber's UUID alone no
longer exports, wipes or blocklists anyone: `POST /subscription/export/{uuid}` and
`POST /subscription/wipe/{uuid}` answer 404. An application that used those sub-only paths for
data export or erasure must use a campaign's or marketing send's own paths, or the admin API
(`GET /api/subscribers/{id}/export`, `DELETE /api/subscribers/{id}`). Opt-in mail still confirms
pending subscriptions, and its links end pending double opt-ins only (D137): an active single opt-in
membership is kept. A test send still shows its test page.

From the release that suppresses after a wipe (D125), a person who wiped their data is not put back
on a list by the next event, create or import that names their address. Before upgrading, decide
whether your integration should re-subscribe such people: it now gets `suppressed` in the event's
`grants` and must ask the person to confirm, or an operator must clear the suppression with
`DELETE /api/suppressions`. A wipe's `subscriber.deleted` webhook now carries the external ID and
list IDs, so a receiver that stored only the numeric ID and UUID needs no change, and one that
matches on the external ID now sees it for a wipe as well.

From the release that hardens personal pages and throttles export mail (D122), four things change.
The block on private webhook targets (`webhooks.block_private_addresses`) is on for a new install. An
upgrade turns it on once, when it stored `false`: an earlier release stored `false` for every install,
so the upgrade cannot tell a value nobody chose from one somebody did. An operator who chose `false`
for a receiver on a private network sets it back to `false` after the upgrade, under Settings →
Security (since projects, the instance Settings page), or with
`PUT /api/instance/settings/webhooks.block_private_addresses` and the body `false`. A later
`false` is kept, and the upgrade does not run again. At every start while the block is on, the log
and stderr name each enabled webhook whose target the block refuses, as
`Webhook <id> target <host> is refused by webhooks.block_private_addresses`: the ID and the host
only, never the path, the query or the secret. A refused webhook gets no request until you turn the
block off or point the webhook at a public address. The personal pages (the `/subscription/`, `/m/`
and `/campaign/` paths) answer with `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
`X-Frame-Options: DENY` and `frame-ancestors 'none'`, so they cannot be framed, except the signup form
(`/subscription/form`), which shows no subscriber data and keeps only the first two, so it can still be
embedded in an iframe. A person who asks for their data twice within ten minutes gets one data mail;
the second request answers the same page and sends nothing.

Migrations run at startup and are forward-only, for `instance.db` (its own manifest) and for each
project's database. With migrations pending, startup first writes a verified snapshot of that
database to `backups/pre-migration/` (`instance-…` or `<slug>-…`) and refuses to migrate if it
cannot. Those snapshots are plain
`.db` files that are never removed automatically; `--verify` reads them too, an `instance-…`
snapshot as `instance.db` and a `<slug>-…` one as a project's database. To go back: stop,
restore the backup from step 1, and put back the old executable. Do that only right after a failed upgrade: it erases
everything since the backup, in every project, such as new subscribers, unsubscribes, received mail and the record of
what was already sent.

A version with `-` in it, such as `0.1.0-rc.1`, is marked as a prerelease. Do not run one in
production.

A pre-migration snapshot carries a [hold](#restore), like a backup, and everything in Restore
applies if you put one back: it is an older moment, and it sends nothing until you release it. A
snapshot taken before this rule existed has no hold and must not be started without the same
review; `--verify` prints no `Hold:` line for it. The install the snapshot came from is not held.
A migration that fails rolls its own transaction back and the server exits: the live database
stays at its previous version, without a hold, and nothing is restored from the snapshot.

## Admin notifications

Operators can receive notifications for campaign and import events by configuring `app.notify_emails` (a comma-separated list of email addresses on the General settings tab in the Admin UI, or an array of strings in `PUT /api/settings/app.notify_emails`). When configured, system notification emails are sent using listmonk's built-in templates from `app.from_email[0]`, with at most one notification per status change, sent after the change commits when:
- A campaign **finishes** (audience exhausted or zero recipients), is **cancelled** via the API, or **pauses automatically** upon reaching `app.max_send_errors`.
- A subscriber CSV import **finishes** or **fails**.

If `app.notify_emails` is empty or unset, no notifications are generated. Each address is checked when you save the settings: a new or changed entry that is not a valid email address is refused, and nothing is saved (D136). An address already stored is not checked again, so an older one does not block saving another setting; a send skips such an entry and logs it as an error on every notification, and the valid entries still receive the mail. If `app.from_email[0]` is not a valid address, no admin notification is sent and the bad value is logged once per distinct value per process, because the sender would be refused by SES. Nothing falls back to another sender. A notification that cannot be queued is logged and never changes the campaign or import it reports on. Notifications are delivered via the durable transactional outbox queue and do not interfere with subscriber metrics or webhooks.

## Outbound webhooks

iglo.email posts a signed JSON `POST` to each URL you configure, for the events listed in
[04-sending.md](design/04-sending.md#outbound-webhooks): an unsubscribe, a blocklisting, a deletion,
a stored bounce and a failed send. Create a webhook with `POST /api/webhooks` (`webhooks:manage`).
Its `secret` is in that one answer, and a rotation answers with the new secret the same way. `PUT` changes the URL, events or `enabled`, and
`DELETE` removes it with its deliveries. `GET /api/webhooks/{id}/deliveries` shows each delivery's
status and last error, never its payload.

### Signature

Each request carries `X-Iglo-Email-Signature: t=<unix>,v1=<hex>`. The `v1` value is HMAC-SHA256,
keyed with the secret, over the text `<unix>.<body>`, where `<body>` is the exact bytes of the request
body. During a secret rotation the header has one `v1` per secret, the new one first, and a receiver
accepts the delivery when any of them verifies.

### Rotating the secret

`POST /api/webhooks/{id}/rotate-secret` (`webhooks:manage`) makes a new secret and returns the
webhook with it in `secret`, once. An optional JSON body `{"overlap_hours": 24}` sets how long the
old secret keeps signing: an integer from 0 to 168, 24 by default. `0` drops the old secret at once.
The answer's `previous_secret_until` is the moment it stops, or `null` when none is in its window.

To rotate without losing deliveries: rotate, then give your receiver the new secret at any point
before `previous_secret_until`. Until then every delivery carries both signatures, so a receiver that
holds either secret accepts it. After the window only the new secret signs. Each attempt is signed
when it is sent, so a retry after the window carries the new signature alone. A second rotation during
an overlap ends the earlier old secret at once: only the newest and the one before it sign. The stored
old secret is removed by the retention pass within about an hour of its window's end; signing stops at
the window's end whatever the time of that pass.

### Verifying a delivery

The receiver's rules:

- **Verify the exact body.** Compute the HMAC over the raw bytes of the request body, before any
  JSON parsing or re-encoding, and compare with a constant-time function. Pass `await request.text()`
  to the helper, never a re-serialised object: `JSON.stringify` of a parsed body changes the bytes.
- **Accept any `v1` value** that matches one of your secrets: the current one, and a rotated one
  while its window is open.
- **Timestamp tolerance.** Reject a `t` more than 5 minutes from your clock (300 seconds either way).
  Each attempt carries a fresh `t`, so a retry passes.
- **Replay window.** Keep each delivery `id` (the body's `id`) for at least 25 hours. iglo.email
  retries a delivery for up to 24 hours, with the same `id`, and a copy that arrives again is a
  duplicate, not a new event.
- **Body size cap.** Read at most 64 KiB and answer `413` above it. A delivery holds IDs and short
  fields, so this is well above any delivery iglo.email sends.
- **2xx only after the durable write.** Record the `id` and apply the change in one transaction,
  commit it, and then answer. Any non-2xx answer is retried for up to 24 hours, and a `2xx` sent before
  the commit would be lost if the process died. A duplicate of an applied `id` answers `2xx` too: the
  first answer may have been lost on the way back.

The helper below implements the signature, the timestamp and the replay check. It needs no package
beyond Node's standard library and runs under Bun or Node. `applied(id)` must read the same table that
the delivery's transaction writes, inside that transaction (`BEGIN IMMEDIATE` in SQLite), so two copies
of one delivery cannot both pass the check. It throws `bad_timestamp`, `bad_signature` or `replay`:
answer `2xx` to `replay` and `4xx` to the others.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

/** Seconds either side of the signed time that a delivery may carry. */
const TOLERANCE_SECONDS = 300;

export interface Delivery {
  id: string;
  event: string;
  occurred_at: string;
  data: unknown;
}

/**
 * Verify one delivery and return it. `raw` is the exact request body, `header` is the
 * X-Iglo-Email-Signature value, `secrets` are the current secret and any rotated one still in its
 * overlap, and `applied(id)` tells whether this delivery id was already applied. Throws on failure.
 */
export function verifyDelivery(
  raw: string,
  header: string,
  secrets: ReadonlyArray<string>,
  applied: (id: string) => boolean,
  now = Date.now() / 1000,
): Delivery {
  const time = Number(/(?:^|,)t=(\d+)/.exec(header)?.[1]);
  if (!Number.isSafeInteger(time) || Math.abs(now - time) > TOLERANCE_SECONDS) {
    throw new Error("bad_timestamp");
  }
  const given = [...header.matchAll(/v1=([0-9a-f]{64})/g)].map(([, hex]) =>
    Buffer.from(hex ?? "", "hex"),
  );
  const valid = secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(`${time}.${raw}`).digest();
    return given.some((signature) => timingSafeEqual(signature, expected));
  });
  if (!valid) {
    throw new Error("bad_signature");
  }
  const delivery: Delivery = JSON.parse(raw);
  if (applied(delivery.id)) {
    throw new Error("replay");
  }
  return delivery;
}
```

To read the body within the 64 KiB cap, use this in place of `request.text()`. It counts the bytes as
they arrive, so a chunked request without `Content-Length` is capped too. Answer `413` on `null`:

```ts
/** The body as text, or `null` above `limit` bytes. */
export async function readBody(request: Request, limit = 64 * 1024): Promise<string | null> {
  const reader = request.body?.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
```

The helper is tested with the server's own deliveries, a rotation and a tampered body, in
`test/webhooks/verify.test.ts`, which also fails if this block and that file differ.

## Monitoring

- `GET /health` is public and answers `200` and `{"data":true}` once the server is listening. On a
  [held](#restore) install the body is byte for byte the same, so a balancer that matches it keeps
  routing unsubscribes here, and the response adds `X-Iglo-Email-Hold: <since>`. Alert on that
  header: nothing is being sent. Every signed-in admin page gives the reason. `/health` reads that
  one row and does not exercise the sending loops. `GET /api/health` needs an API user.
- `/health` answers for the project whose host it is called on: on the instance host and on any
  host no project claims, the primary project's. A held project answers with the header while the
  others do not; a held `instance.db` adds it on every project. With no primary project, `/health`
  on those hosts is the instance's own: `200 {"data":true}` while every project's loops run.
  Probe each project's host to watch its hold.
- A loop that fails for good stops the whole process, with a nonzero exit, so a supervisor with
  `Restart=on-failure` restarts it. Alert on restarts.
- Watch free disk on the data directory and on the backup destination, and the age of the newest
  backup.

## Logs

The server writes only errors and things that need attention, to stderr, with the whole error
there: journald, with the unit above. An attention line is one plain line; an unexpected error
keeps its stack. Every stderr line starts with `[<slug>] ` for a project's line or `[instance] `
for the instance's own (the send queue, the SES account and quota guard, unmatched SES notices,
leftover project directories). Treat that log as sensitive.

Each project keeps the last 5,000 of its own lines in memory, for its `GET /api/logs` and Logs
screen, each only a time and either a fixed message (an attention line) or, for an unexpected
error, its class, because that project's `settings:get` readers see them. The instance keeps its own
5,000, with the whole text of its attention lines, since only the admin reads them. The instance
Logs page (`/_/admin/instance/logs`) merges the instance's lines and every project's by time, each
labelled with its source, newest 5,000; it is rendered when opened. For the detail, go to stderr.

## Sizes and capacity

Measured on one shared 6 vCPU VM with SQLite on ext4. These are observations, not guarantees.

| Measure | Result | Source |
|---|---|---|
| Campaign sending | 79.7 messages/s, 78.8/s under mixed load, against a target of 50 | [M6.1b](perf/M6.1b-throughput.md) |
| Events API | 100 events/s, p95 22 ms alone and 51 ms under mixed load | [M6.1b](perf/M6.1b-throughput.md) |
| Server memory | 106-119 MiB resident in those runs | [M6.1b](perf/M6.1b-throughput.md) |
| Read helpers | up to two at a time, 256 MiB each at most | [D62](design/09-decisions.md#d62-read-only-helper-processes-for-slow-reads) |
| Database, 1,000,000 subscribers | 600 MiB with memberships; 822 MiB with a year of views, clicks and sends | [M6.2](perf/M6.2-backup.md), [M4.6](perf/M4.6-maintenance.md) |
| Backup, 1,000,000 subscribers | 16-18 s in all, 2.7 s of it the snapshot; 73 MiB resident; server write stall up to 0.45 s | [M6.2](perf/M6.2-backup.md) |

Plan for a disk of at least twice the data directory, for the backup that is built beside it, plus
what is kept. With `app.cache_slow_queries` on, dashboard reads stop holding the WAL open
([D62](design/09-decisions.md#d62-read-only-helper-processes-for-slow-reads)).

Analytics and report reads have two further limits ([D62](design/09-decisions.md#d62-read-only-helper-processes-for-slow-reads),
[measurements](perf/B7-load-memory.md)):

- **Slow downloads.** Finished responses over 64 KiB that a client has not yet received are held
  in memory up to 64 MiB in all. Past that, a new analytics read gets `503` before it starts;
  retry shortly. Normal dashboards and reports are unaffected.
- **Continuous polling.** If reads overlap for 15 s without a pause, new reads wait for the
  running ones to finish and the server checkpoints the WAL, so polling with no gap cannot grow
  it without limit. An occasional report that takes a few seconds longer is the sign.

Large subscriber selections (`per_page=all`, exports, bulk actions on a query) write the matching
IDs to `stage/` in the project's directory while they run, about 8 bytes each. The files are removed as
the request ends, and any left by a killed server when it next starts.

## Retention

These run by themselves and, but for the SES events, have no settings
([D70](design/09-decisions.md#d70-send-history-is-kept-and-its-bodies-are-dropped-retention-shares-one-paced-loop)):

| What | When | What stays |
|---|---|---|
| Expired sessions | Within an hour of expiry | Sessions still valid |
| Finished webhook deliveries | 30 days after their last change | Pending deliveries, always |
| The message body of a finished send | 30 days after the send was created | The row, its links, and all analytics |
| Events | 400 days after receipt | Newer events |
| SES messages and their events ([D207](design/09-decisions.md#d207-ses-events-make-the-deliverability-statistics-b191-2026-12-13)) | `ses.events_retention_days` (90) after the message was sent | Newer messages |

Sessions, deliveries, send bodies and events share one loop that takes at most 100 rows from one
of them, then pauses 250 ms, so a large expired backlog never holds back a send. The loop clears about 380 rows a second in
total (measured with events alone, [D74](design/09-decisions.md#d74-synchronous-attachment-sends-share-a-memory-budget-event-retention-joins-the-paced-loop)); owners with a backlog take turns, so each gets a share of that, and send bodies, 50 rows a pass, are slower in rows.
A session with no stored expiry (written before sessions captured one) goes seven days after creation, to the millisecond.

- After 30 days a `failed` or `unknown` send can no longer be resent: `POST /api/sends/:id/resend` answers 409.
- After an upgrade from a version without this, the first start works through what has built up
  at about 380 rows a second across all four together, while sending goes on. A million rows take about three quarters of an hour, and a backlog in every table a few hours,
  and nothing needs watching ([measurements](perf/B2-retention.md)).
- Freed space goes back to SQLite for later rows, so the file stops growing but does not shrink.
- `sends` rows are kept for good. Their size is small, and old links and analytics read them.

## Site URL and the public pages

`app.site_url` is your own site, such as its homepage ([D123](design/09-decisions.md#d123-public-pages-and-subscriber-mail-say-what-happened-and-a-wipe-asks-first-lead-2026-11-21)).
It is empty by default. When it is set, the logo on every public page links to it, every result,
error and missing page gets a "Back to <site name>" link, and the site name in the subscriber mails
(the data and the opt-in mail) links to it in their footers. Without it, the logo links to the
subscription page when that page is on, and to nothing otherwise.

- **How to set it.** In the admin's General settings, under Site URL, or with
  `PUT /api/settings/app.site_url` and a JSON string. It takes effect at once.
- **What it accepts.** An absolute `http://` or `https://` URL with a host, such as
  `https://www.example.com`, with or without a query string (for example
  `https://www.example.com/?utm_source=email`). It takes no user name, password or fragment, and no
  control character. A value that is refused names the fix, and the stored value stays as it was.
- **What it is not.** It is not the root URL. The root URL is the address of this installation,
  which the links in mail and in the admin are built from.

## Brand, fonts and the source offer

The public pages and the subscriber mail take the operator's brand ([D127](design/09-decisions.md#d127-the-operators-brand-replaces-the-credit-and-the-source-offer-stays-in-the-admin-lead-2026-11-20)).
In the admin, under Settings > Appearance > Public, the Brand card sets three things. Settings >
General has the logo and favicon, each with Upload and Remove; Save stores the result.

- **Accent colour.** A hex colour, `#rgb` or `#rrggbb`, for the links and buttons of the public
  pages and the accent of the subscriber mail. Empty keeps the built-in blue. A set accent also
  draws a rule above the page's card.
- **Font.** `system-sans` (the default), `system-serif`, `system-mono`, or the name of a Google
  Fonts family such as `Lora`: letters and digits, with single spaces between words, at most 60
  characters. The subscriber mail takes the font as an inline style but does not load a web font.
- **Header.** `auto` shows the logo when one is set and the site name otherwise. `logo`, `name` and
  `logo_and_name` show what their names say. The header links to the site URL when it is set (see
  above).

A value outside these rules is refused with a 400, and the stored value stays as it was.

**Privacy of a Google font.** When a Google Fonts family is set, every public page and the admin
sign-in page make the subscriber's or operator's browser load its stylesheet from
`fonts.googleapis.com` and its files from `fonts.gstatic.com`, so Google receives the address and
the time of each page view. A system font makes no such request. Choose a system font if the
subscribers' privacy rules out that request.

**Source offer.** iglo.email is licensed under AGPL-3.0. Section 13 asks that a modified version
offers its source to all users who interact with it remotely, and a subscriber who uses its public
pages (subscribe, confirm, manage, unsubscribe) is one of them. The admin profile links the upstream
repository, `https://github.com/iglo-tech/iglo.email`, which is the built-in offer for operators.
An operator who modifies iglo.email must keep offering its source to every such user, not only to
the admins: the admin link does not discharge that for subscribers. Offer the modified source from
a page the subscribers can reach, such as the site's footer or a link on its public pages.

## Privacy: wipes and suppressions

A person who wipes their data through a link in mail or a campaign (the paired paths of
[D126](design/09-decisions.md#d126-privacy-and-blocklist-need-a-paired-send-or-campaign-lead-2026-11-20))
first sees a page that says what the wipe removes. Nothing is deleted until they press its button
([D123](design/09-decisions.md#d123-public-pages-and-subscriber-mail-say-what-happened-and-a-wipe-asks-first-lead-2026-11-21)).
The wipe removes their subscriber row and leaves a suppression ([D125](design/09-decisions.md#d125-a-self-wiped-person-is-not-silently-re-opted-into-marketing-lead-2026-11-20)):

- **What it keeps.** Keyed hashes (HMAC-SHA-256) of the normalised address and of the external ID
  when there is one, the list IDs the person had, and the time. The key is one random value in
  the database. No address, name or external ID is stored in plain, and no route returns a hash.
- **What it does while it stands.** An admin create or an import adds the person to no list. A
  public signup joins only double opt-in lists, and the person gets the opt-in mail, which is their
  own confirmation. An event's `grant_lists` answers `suppressed`, and an event starts no sequence
  with a marketing step. Transactional mail is not affected.
- **How it ends.** The person confirms through their opt-in mail, or an operator removes it:
  `DELETE /api/suppressions` with `{"email": "…"}` answers `{"removed": n}`. It needs
  `suppressions:manage`, a permission of its own (see [API user for an app integration](#api-user-for-an-app-integration)):
  the built-in Super Admin holds it, and no other role does unless an administrator grants it. A
  request without it is refused with 403 and removes nothing. Use this only when the person asks for it.
  The request matches the address only. A suppression that also names an external ID (a self-wipe
  of a subscriber with one, or a source user leaving, see [External sources](#external-sources))
  goes with its address, so a person now known under another address needs the address the
  suppression was written with; their new one answers `{"removed": 0}`.
- **What your system receives.** A wipe's `subscriber.deleted` webhook carries the external ID and
  the list IDs, with an empty address, so your system can honour the erasure. iglo.email drops
  both from its stored copy when that delivery ends. Keep them in your system only as long as your
  own privacy policy says.
- **Copies of a transactional mail.** A Cc or Bcc copy holder who opens the mail's manage link sees the
  subscriber's confirmed lists, with no name field, and can end them. A copy cannot rename the subscriber
  or wipe their data, and export still mails the address on record ([D137](design/09-decisions.md#d137-a-transactional-manage-view-never-renames-is-titled-as-the-email-settings-page-and-the-placeholders-links-end-pending-double-opt-ins-only-lead-2026-11-23)).
- **Backups.** A wipe does not reach backups taken before it, and a backup holds the suppression key
  with the hashes, as it holds everything else in the database (see [Backups](#backups)).

### What each way of stopping mail stops

Three ways stop a person's mail, and they do not do the same things ([D128](design/09-decisions.md#d128-public-pages-offer-only-what-a-subscriber-can-act-on-and-all-lists-unsubscribing-is-not-a-blocklist-lead-2026-11-20)).
The first two are what a reader can do on a public page; the last is an operator's. A self-wipe writes the same suppression as the all-lists option, described below.

| What happens | One list unsubscribe (a mail's link, the page's form, the API) | "Unsubscribe from all mailing lists" (the public page) | Blocklist (admin, API, bounces) |
|---|---|---|---|
| Marketing mail to the list | Stops for that list | Stops, on every list | Stops |
| Marketing mail on another list | Continues | Stops | Stops |
| A marketing sequence already running | Ends (`unsubscribed`) if it is tied to that list and its next step is marketing. A next step that is transactional continues, even in a sequence tied to the list | Ends now if its next step is marketing (`unsubscribed`). One whose next step is transactional continues, even in a sequence tied to a list | Ends (`blocklisted`) |
| A marketing sequence starting from a new event | Unchanged | Does not start (`suppressed`), and neither does a sequence with any marketing step | Does not start (`subscriber_blocklisted`) |
| Transactional mail and transactional sequence steps | Continue | Continue. A sequence with a marketing step does not start for a later event, so its transactional steps do not send either | Stop |
| The subscriber's status | Unchanged (`enabled`) | Unchanged (`enabled`) | `blocklisted` |
| Webhook | `subscriber.unsubscribed`, with `data.list_ids`; no `suppressed` field | `subscriber.unsubscribed`, with `data.list_ids` and `data.suppressed: true` | `subscriber.blocklisted` |

- **A bounce's `unsubscribe` action** is not in the table's columns. It takes every list the address is still subscribed to,
  keeping the status, and each of those lists ends its enrollments as the single-list column does. So a transactional-only sequence
  tied to one of those lists keeps sending to the address that bounced, and its marketing steps end. A bounce's
  `blocklist` and `delete` actions stop everything, as the last column does. ([D128](design/09-decisions.md#d128-public-pages-offer-only-what-a-subscriber-can-act-on-and-all-lists-unsubscribing-is-not-a-blocklist-lead-2026-11-20) items 9 and 11.)
- **"Next step"** is the step the enrollment runs next: its current step, or, when that step was deleted, the first active
  step after it. A deleted marketing step whose next active step is transactional keeps its enrollment running.

- **Unsubscribe from all mailing lists** is the page's option for a person who wants no marketing at all. It is not a
  blocklist: a person who ticks it still receives receipts, payment reminders and password resets. It writes the same
  suppression a self-wipe writes (keyed hashes, no address), so a later event, create or import does not put the person
  back on a marketing list, until they confirm through a double opt-in mail or an operator removes it with
  `DELETE /api/suppressions`. It is offered only while `privacy.allow_blocklist` is on. That key keeps listmonk's name, but it
  now only switches this option on or off: the admin's label reads "Offer unsubscribe from all lists", and nothing it does
  blocklists anyone. The admin blocklist, which an
  operator sets on the subscriber, still stops every mail, transactional included.
- **For integrators.** The all-lists option writes the marketing suppression, and that suppression stays until the
  person confirms through a double opt-in mail or an operator runs `DELETE /api/suppressions`. While it stands:
  a public signup to a single opt-in list joins nothing (a public signup joins double opt-in lists only), and an
  app's list grant (`grant_lists` on an event) answers `suppressed`. An app that lets the person opt back in must
  handle `suppressed`, and send them through a double opt-in confirmation or ask an operator to clear the suppression.
- **An address rule** (`/api/address-rules`, [Address validation](#address-validation)) is a fourth way, and the operator's
  for every project at once: a blocked address or domain gets no mail of any kind from any project, and cannot be
  stored as a new subscriber, except as a blocklisted one (an API create with status `blocklisted` or a blocklist
  import, which suppress it). Test sends of campaigns and steps are not checked. It changes no subscriber's status
  and writes no webhook.
- **Your privacy notice** can say the all-lists option is an unsubscribe for marketing, and that transactional mail
  continues, because a receipt or a password reset is not marketing.

## Attachment sends

`POST /api/tx` with caller attachments, or with a template that embeds images, holds memory until
the SMTP server answers. All such requests share 128 MiB of measured memory
([D74](design/09-decisions.md#d74-synchronous-attachment-sends-share-a-memory-budget-event-retention-joins-the-paced-loop),
[D87](design/09-decisions.md#d87-the-tx-attachment-budget-counts-measured-memory-b26)):
a request that finds no room waits up to 2 seconds and then gets `429` with `Retry-After: 1`,
before anything is journaled, so retrying it is safe. A caller that sees this often should send
`async` or fewer, smaller attachments at once. There is no setting.

## Admin Content-Security-Policy

Every HTML page under `/_/admin` has a Content-Security-Policy
([D71](design/09-decisions.md#d71-admin-pages-have-a-content-security-policy-and-the-editor-stays-in-the-page)).
Do not replace or weaken it at the proxy, and do not add a second one there: browsers enforce both.

- `appearance.admin.custom_js` runs, as `/_/admin/custom.js`, but cannot use `eval` or inline handlers,
  load a script from another origin, or call another origin. Custom CSS cannot load fonts or images
  from another origin.
- Images load from this address, the root URL's origin and the favicon's. Set `app.root_url` to the
  address the admin is used at, or media in the rich-text editor waits behind its notice.
- Remote images in a campaign body stay unloaded until **Show remote images** is pressed, for that
  page load only.

## Public form CAPTCHA

Open public forms attract signup spam. Turn a CAPTCHA on in Settings → Security before linking
`/subscription/form` or pasting a form from Lists → Forms on another site.

- **ALTCHA** needs no account and sends nothing to a third party. The browser solves a SHA-256
  proof of work, at most *complexity* hashes (300,000 by default, about a second on a laptop).
  Challenges are valid for five minutes, each solution is accepted once, and a restart refuses
  challenges issued before it. The form loads `/public/static/altcha.umd.js` from this server and
  fetches its challenge from the root URL, so the root URL must be the address visitors use. A
  form pasted on another site also needs that site's origin in `security.trusted_urls`: the
  widget script and the challenge are then served with CORS headers for that origin, as in
  listmonk. A site that is not listed gets no header, so its browser refuses the widget and every
  signup from that page is refused too. If the site has its own Content-Security-Policy, it must
  allow this server in `script-src` and `connect-src`, and `blob:` in `worker-src`.
- **hCaptcha** needs a site key and secret from hcaptcha.com. Each form post calls hCaptcha's
  `siteverify` with a 5 s timeout, so the server needs outbound HTTPS to `hcaptcha.com`; when that
  fails, or answers anything but success, the signup is refused, never let through.

Only one provider is used: ALTCHA if both are enabled. `POST /api/public/subscription`, the JSON
API, never asks for a CAPTCHA, as in listmonk; the subscribe rate limit is its protection. Keep
lists private if that API is not meant to be public.

## MCP (Model Context Protocol)

The MCP endpoint at `POST /api/mcp` is the path for an agent working on a project for a person (Claude Code, Cursor, Cline, etc.). Each project serves its own, on its own host, with that project's API users: a token reaches only the project that created it, no tool takes a project argument or names another project, and the server's instructions name the project and say the endpoint serves only it. `get_sending_capacity` reports the instance's totals for the SES quota, never another project's campaigns, and the instructions tell the agent to check it before scheduling a large campaign. Applications use the REST API with an API user of their own, as [above](#api-user-for-an-app-integration) describes ([D108](design/09-decisions.md#d108-mcp-is-the-agent-path-for-content-the-server-says-so-and-the-readme-links-to-it-lead-2026-11-17)). The agent can author and test content (templates, sequence steps, campaigns), upload media, inspect subscribers, events, sends and bounces, and change settings. It can do everything its credential's role allows, with the same permissions as the REST API, except the operations excluded as borderline dangerous or not agent actions: changes to users and roles (reading them is a tool), the caller's own login, two-factor setup, bulk deletes, deletes addressed by a query, bulk changes selected by a query, and replacing all settings at once. The hand-written tools of [D91](design/09-decisions.md#d91-mcp-endpoint-for-template-and-campaign-editing-lead-2026-11-07) are joined by one tool per remaining API operation; [D98](design/09-decisions.md#d98-mcp-covers-every-operation-except-a-short-exclusion-list-lead-2026-11-13) lists the exclusions and the rules. The server sends its own instructions with the connection, so an agent reads the authoring loop before its first call.

To connect an MCP client, use the Streamable HTTP transport with an API user authorization header:

```sh
claude mcp add --transport http iglo https://<project-host>/api/mcp --header "Authorization: token <user>:<key>"
```

The same connection as a project `.mcp.json` is in the [README](../README.md#if-you-are-an-ai-agent). Do not commit a file that holds a real token.

This endpoint has no mail. The shared Inbox has [its own](#connect-an-ai-agent-to-the-inbox), with one token for all projects.

### Authoring loop

For a sequence step, the loop is the one the server instructions give, with the tools as they are named in `tools/list`:

1. `get_sequence` lists the steps and their IDs.
2. Change the step with `update_sequence_step` (its subject or its transactional template), or edit the template with `update_template`. Read `template_reference` before writing any Liquid.
3. `preview_sequence_step` renders the step with a real `subscriber_id` or a `sample`, and writes nothing.
4. `test_sequence_step` sends it to up to five addresses as a labelled test. The test is real mail, and nothing is journaled or enrolled. A `true` means it was queued, not delivered: the person checks their inbox. A test writes no send row, so the sends list never shows it. A test that fails at SMTP time, or whose message later bounces or draws a complaint, appears in `get_logs`, the server's attention log ([D114](design/09-decisions.md#d114-test-sends-leave-a-trace-lead-2026-11-19)); a test that shows nothing there may still be delayed or filtered by the receiver. A list whose addresses are all blocklisted answers `400` naming them. Never repeat a send to check it, real or test.
5. `get_sends` lists real sequence and transactional sends, and `get_bounces` lists the bounces that came back. Use them for real sends; a test (step 4) is not in `get_sends`.

A campaign follows the same loop with `update_campaign`, `preview_campaign`, `campaign_text` and `send_campaign_test`, and its test is confirmed as step 4 is. A tool error carries the API's message; the agent corrects the arguments it names.

### Security and role recommendations

- Do not use administrative accounts for AI agents. Create a dedicated API user (`type: "api"`) with a restricted user role holding only the necessary permissions:
  - For template work only: `templates:get` and `templates:manage`.
  - For campaign editing: `campaigns:get` and `campaigns:manage` (or `campaigns:get_all` / `campaigns:manage_all`), and optionally restrict access using a list role to only the lists the agent is allowed to target. `list_media` also needs `media:get`.
  - For sequence step content: `sequences:get` to read and `sequences:manage` to change a step; `tx:send` for `test_sequence_step`, which mails a test; and `sends:get` and `bounces:get` for `get_sends` and `get_bounces`, which check real sends. Changing a step of a live sequence changes the messages of everyone who has not reached that step yet. Saving a step rewrites the whole sequence, so it also needs `subscribers:sql_query` when another step of the sequence has a raw-SQL condition.
  - `list_lists` shows only the lists the caller's role can read (`lists:get_all`, or a list role that covers the list).
  - Read-merge tools (`update_campaign`, `send_campaign_test`, `preview_campaign`, `campaign_text`, `update_sequence_step`) read the stored object before they save or render it. `preview_campaign` and `campaign_text` read only when their input omits fields; `send_campaign_test` always reads. A role with the write permission but not the read permission gets a tool error that names the read permission, and nothing is written; give the role both. For campaigns the read permission is `campaigns:get_all`, or `campaigns:get` with a list role that includes one of the campaign's lists.
- Sample agent role, for an agent that should do nearly everything (D98): `bounces:get`, `bounces:manage`, `campaigns:get`, `campaigns:get_all`, `campaigns:get_analytics`, `campaigns:manage`, `campaigns:manage_all`, `campaigns:send`, `lists:get_all`, `lists:manage_all`, `media:get`, `media:manage`, `sends:get`, `sends:manage`, `sequences:get`, `sequences:manage`, `settings:get`, `settings:manage`, `subscriber_events:create`, `subscribers:get`, `subscribers:get_all`, `subscribers:import`, `subscribers:manage`, `templates:get`, `templates:manage`, `tx:send`, `webhooks:manage`. It is every permission that a non-excluded operation uses, except `users:*`, `roles:*`, `settings:maintain`, `suppressions:manage` (which removes a person's suppression, so it is a deliberate grant) and `webhooks:post_bounce`, which only the mail provider's bounce callback needs. Each job set in [API user for an app integration](#api-user-for-an-app-integration) is part of it. `list:get` and `list:manage` are list-role grants, not user-role permissions, so a list role adds them to narrow the agent to some lists. `subscribers:sql_query`, which allows raw SQL in subscriber queries and sequence conditions, is not in the set; add it only if the agent needs it. `campaigns:send` and `tx:send` let it send real email. `sends:manage` resends a message, `subscribers:manage` can send the opt-in mail, and `settings:manage` lets it change any setting, so give the role only to a credential you trust with those.
- A path argument must be a value of its parameter: a numeric ID is a positive integer, an enumerated value is one of its values, and no value may be `.` or `..` (written or percent-encoded). Any other value is refused with a tool error and nothing is sent.
- Every answer is capped at 1 MiB, JSON, CSV and HTML alike, and the cap is read before anything is parsed. An answer over it is not returned: the tool answers with an error. For a JSON list, such as `get_subscribers` with `per_page=all` on a large base, it says to narrow the answer with `page` and `per_page`, or to fetch it from the REST API. For a CSV or HTML answer, it names the REST endpoint, such as `GET /api/subscribers/export`. A JSON answer under the cap comes back as its parsed value and as compact text, both at most 1 MiB (D98). An upload is limited to 1 MiB decoded (D98).
- The endpoint validates incoming `Origin` headers against the project's root URL and rejects foreign origins with HTTP 403.
- Unauthenticated requests receive HTTP 401 before any JSON-RPC processing.
- All operations are dispatched in-process with the caller's credentials and permissions; the MCP server owns no direct database tables.

## Defaults for open questions

From [Open questions](design/10-open-questions.md), until the owner decides otherwise:

| Question | Default in effect |
|---|---|
| Where does the first instance run? | A VPS with a persistent volume, behind the existing reverse proxy, with the nightly `backup` above sent off-site. Litestream is not recommended or tested; replication is the operator's choice. |
| Public subscription forms in v1? | The pages are there, with ALTCHA or hCaptcha available; see [Public form CAPTCHA](#public-form-captcha). The first consumer adds people through the API. |
| Existing listmonk data? | None is imported. There is no listmonk importer. |
| Public repository? | Public, under the AGPL-3.0. |

## Unverified

- Delivery through a real SMTP provider, and DKIM against real receivers. Tests use a local sink
  only.
- TLS with a certificate from a certificate authority: the nginx example ran with a self-signed
  test certificate only, since issuing one needs a public domain.
- A restore from real off-site storage.
- Native Linux arm64. The release runs the arm64 executable in a locally built
  `linux/arm64` image under QEMU on an x86-64 host. The published image itself was run only on amd64.
- The [inbox setup](#inbox-receiving-mail-and-11-email) against a live AWS account, mail host or phone. On
  2026-12-23 its steps ran on the compiled executable with stand-ins for S3, SNS, SMTP and IMAP, and the app in
  desktop Chromium, also at phone size. The AWS console, DNS, spam placement, installing on a real phone and
  receiving a notification there follow the code and the providers' documentation only. Not confirmed in those
  documents: that receiving servers of SES pass an MTA-STS policy in `enforce` mode, that Gmail offers "All
  Mail" only with "Show in IMAP" on, and that a mail host you leave still delivers its own customers' mail to you
  internally.
- Translations other than English have not been reviewed.
- PDF viewers other than desktop Chromium and Firefox. Those two were checked on 2026-11-09 with a
  hostile PDF: its JavaScript ran only inside the viewer and sent no request to `/api/*`
  (see the media serving row in [07-api-and-ui.md](design/07-api-and-ui.md)). iOS and Android viewers
  are untested and need no check: only accounts with `media:manage` can upload, so the risk is one
  such account acting as a full admin (D95).

Known limits rather than unknowns: a [hold](#restore)
is in what `backup` and the migration runner write, so a disk image or a hand copy does not add
one (it keeps the row of a database already held) and must not be started without the same
review.
