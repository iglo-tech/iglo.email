# Importing selected EML files and an IMAP inbox

On 2026-12-28 both builds imported a local IMAP inbox at a median **24.4 messages/s**. The [candidate](https://github.com/iglo-tech/iglo.email/pull/383) also imported individual EML files at **28.3 messages/s**. The earlier build has no EML endpoint.

Both compiled servers ran on Linux x86-64 with Bun `1.5.0+9749a871a` and SQLite on disk-backed XFS (NVMe). Each IMAP job and each EML upload and retry series started with a fresh fixture containing one seed message. The same 40 synthetic originals totalled 723,436 bytes. Of these, 32 were plain text and eight had one 64 KiB binary attachment each.

| Path | Batches | Median ms per 40 | Range in ms | Items/s at median |
| --- | ---: | ---: | ---: | ---: |
| IMAP on `9318b2ea` | 10 | 1638.52 | 1490.49–1669.46 | 24.4 |
| IMAP on the candidate | 10 | 1638.91 | 1468.79–1752.28 | 24.4 |
| Selected EML on the candidate | 5 | 1412.62 | 1404.33–1429.79 | 28.3 |
| Exact EML retries on the candidate | 5 | 13.74 | 13.65–14.83 | 2910.9 |

IMAP timing starts with the HTTP request and ends at the first completed job status. It includes loopback TLS, listing, fetching, parsing, storage, checkpoints and status polling every 25 ms. All 20 jobs fetched and imported 40 messages each, with zero failures or duplicates. The candidate ran first in five pairs and second in five. Each build was faster in five pairs. The median paired difference was 27 ms longer on the candidate. A shared host and small sample limit the precision of this comparison.

The EML timings cover 40 serial uploads with an instance session and response checks, followed by a separate batch of 40 exact retries. All 200 retries returned the original message and thread IDs. Each run also verified the eight multipart originals and their attachments by downloading and hashing them, with one message per thread. Timings exclude fixture setup and verification downloads. This workload measures one mailbox on loopback with small messages and no competing imports.

<details>
<summary>Reproduction and checksums</summary>

The first line of `dist/.test-build/stamp` is the build input SHA-256. Executable hashes identify the binaries used here and can vary with the build directory.

| Build | Input SHA-256 | Executable SHA-256 |
| --- | --- | --- |
| `9318b2ea` | `a32e4da8cb1e69d5504fc3b328b36f435489aa8e81b1fcd483915bf1bfe94f42` | `1597e21b3fe19ff2e470b4a57845318cc7d79e5c1a57b234a9e4868c833a71d2` |
| Candidate (`src` tree `572ff419e79e8580734b5228f3497c29a243100b`) | `fb159130cb262269e459e0c46e467cd7900c9ceee67fb153407ca05d5467a8e8` | `950b470ba6095dc96f907e65a66dc922456b8da0bdcf7c85b4f163bbd39af2da` |

The concatenated originals in upload order had SHA-256 `232810d41f3d2ab15b76c03ac512eb6db4e247a5daa90f5dbc4747c7ab0e368f`. The decoded file had SHA-256 `944044fe482bc4e91085c15c5a923a1b9e02eac98d3bce04997d6dbecd2a5b8d`.

Run this Bash block from the candidate checkout with `TMPDIR` on disk outside the repo. It reads the JavaScript below and runs it against each build using the local [IMAP fixture](../../test/inbox/imap-fixture.ts).

```bash
(
set -euo pipefail
export TMPDIR="${TMPDIR:?use a disk-backed temporary directory}"
mkdir -p "$TMPDIR/.cache"
control=$(mktemp -d "$TMPDIR/.cache/eml-control.XXXXXXXX")
trap 'rm -rf -- "$control"' EXIT
git archive 9318b2ea1adb390c29a4b91c8a0680c9ff93c521 | tar -x -C "$control"
for dir in "$control" "$PWD"; do
  (cd "$dir" && bun install --frozen-lockfile && bun test/production-build.ts &&
    head -1 dist/.test-build/stamp && sha256sum dist/iglo.email)
done
probe=$(sed -n '/^```js$/,/^```$/p' docs/perf/inbox-eml.md | sed '1d;$d')
unset EML
for first in candidate control; do
  if [[ $first == candidate ]]; then order=("$PWD" "$control"); else order=("$control" "$PWD"); fi
  for pair in 1 2 3 4 5; do
    for dir in "${order[@]}"; do (cd "$dir" && pwd && bun -e "$probe"); done
  done
  if [[ $first == candidate ]]; then
    for trial in 1 2 3 4 5; do EML=1 bun -e "$probe"; done
  fi
done
)
```

```js
import assert from "node:assert/strict";
import {fixture, host, password} from "@/test/inbox/imap-fixture";
import {imapServer} from "@/test/inbox/imap-server";

const file = Buffer.alloc(65536, 90);
const data = file.toString("base64").match(/.{1,76}/g).join("\r\n");
const mixed = ["MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=X", "",
  "--X", "Content-Type: text/plain", "", "Hello", "--X", "Content-Type: application/octet-stream",
  "Content-Disposition: attachment; filename=x.bin", "Content-Transfer-Encoding: base64", "", data, "--X--"];
const raw = Array.from({length: 40}, (_, i) => Buffer.from([
  "Message-ID: <n" + i + "@example.test>", "From: a@example.test", "To: team@example.com",
  "Subject: Item " + i, ...(i % 5 ? ["", "Hello"] : mixed), ""
].join("\r\n")));
const hash = b => Bun.SHA256.hash(b, "hex");
console.log("input", Buffer.concat(raw).length, hash(Buffer.concat(raw)), "file", hash(file));
const f = await fixture();
let server;
try {
  if (!process.env.EML) {
    await f.allow();
    server = await imapServer(f.directory, {INBOX: {flag: "", count: raw.length, message: uid => raw[uid-1]}});
    const input = {host, port: server.port, username: "test", password, mailbox: f.mailbox};
    const start = performance.now();
    const job = await f.finish((await f.job("POST", "imap", input)).uuid);
    const ms = performance.now() - start;
    assert.deepEqual([job.status, job.imported, job.duplicates, job.failed, server.state.fetched.length],
      ["completed", 40, 0, 0, 40]);
    console.log("IMAP ms", ms);
  } else {
    const ids = [];
    for (const duplicate of [false, true]) {
      const start = performance.now();
      for (const [i, body] of raw.entries()) {
        const response = await f.eml(body);
        assert.equal(response.status, 200);
        const {data} = await response.json();
        assert.equal(data.duplicate, duplicate);
        if (duplicate) assert.deepEqual(data, {...ids[i], duplicate});
        else ids.push(data);
      }
      console.log(duplicate ? "replay ms" : "EML ms", performance.now() - start);
    }
    assert.equal(new Set(ids.map(x => x.message)).size, 40);
    const get = path => f.call("GET", "/api/instance/inbox/projects/main/" + path);
    for (let i = 0; i < raw.length; i += 5) {
      const {data} = await (await get("threads/" + ids[i].thread)).json();
      assert.equal(data.message_count, 1);
      const files = data.messages[0].attachments;
      assert.equal(files.length, 1);
      assert.equal(hash(await (await get("attachments/" + files[0].uuid)).bytes()), hash(file));
      assert.equal(hash(await (await get("messages/" + ids[i].message + "/raw")).bytes()), hash(raw[i]));
    }
    console.log("40 unique IDs, 40 matching replays, 8 matching originals and attachments");
  }
} finally {
  server?.close();
  try { await f.stop(); } finally { await f.cleanup(); }
}
```

</details>
