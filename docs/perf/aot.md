# Linux x64 AOT measurements

## Results

AOT cut time to readiness by 150 ms and saved 21.3 MB on disk. The median
session used less CPU, including the faster startup. Peak RSS increased by
11.9 MiB despite the smaller idle footprint, and builds took 1.49 s longer.

| Measure | Old | Canary control | AOT | AOT vs old | AOT vs control |
|---|---:|---:|---:|---:|---:|
| Ready (ms) | 403.89 | 374.83 | 253.50 | −37.23% | −32.37% |
| Request median (µs) | 262.18 | 258.75 | 252.56 | −3.67% | −2.39% |
| Request p95 (µs) | 681.49 | 672.57 | 653.92 | −4.05% | −2.77% |
| Requests/s | 2,566.16 | 2,582.85 | 2,757.13 | +7.44% | +6.75% |
| Server CPU (ms/session) | 973.29 | 938.02 | 749.96 | −22.95% | −20.05% |
| Idle RSS (MiB) | 165.48 | 153.44 | 122.05 | −26.24% | −20.46% |
| Peak RSS (MiB) | 170.60 | 155.62 | 182.48 | +6.96% | +17.26% |
| Executable (bytes) | 116,996,272 | 167,270,864 | 95,734,672 | −18.17% | −42.77% |
| Build (ms) | 329.06 | 188.58 | 1,817.40 | +452.29% | +863.74% |

All 54,000 measured response bodies matched the original fixture exactly.
The host was shared, with other project tests and builds paused. Caches were
warm, frequency scaling was enabled, and two control sessions reached 219 MiB
peak RSS. These are medians on one machine. Single-client reads on a small
database cannot predict behavior with concurrent traffic, writes, email
delivery, larger projects, container limits or ARM64.

Measured executable SHA-256 values identify the files used for this run.
The baseline matched the binary saved before the change. The AOT binary
also matched a second build in the same directory. Builds in other paths
can have different hashes.

- Old `5a63ccb9f1a7cbfb56f68709e9c5bc46b1fafe031a8f3585e84169add2114df6`
- AOT `0381f35bec5d861667f569d2d7b20b8c1d4373c7ae073467413a05af5efd541d`


## Host

Measured 16 December 2026 on a Ryzen 5 5600 (6 cores, 12 threads), Linux 7.0.0-48-generic,
amd-pstate-epp powersave. CPU affinity separated the server (2) from its loopback
client (4). Builds used CPUs 0–5, one at a time, before the runtime measurements.

## Comparison

The baseline is iglo.email 2.5.0 at `6ffd83176afcd3460688266447e1659042131e3b`
with Bun `1.4.5+a7733435c`. Both production columns use `bun run build` with that
build driver. The candidate uses the same application source and these Git blobs
from this change (the inputs that differed in the benchmark exports).

| Path | Git blob |
|---|---|
| package.json | `e47b98acfa81ffadf52434369744c9a0d4c18cab` |
| scripts/aot.ts | `c30f40a0867f06569403e8a004d5ec33e25dcf04` |
| assets/licenses/bun-LICENSE.txt | `0744b97a1c000ffa343e35546cb3f74898f91fc7` |

The control runs `bun run assets:build` and the candidate's canary compiler
with `build --compile ./src/main.ts --outfile ./dist/iglo.email`. Its source
and compiler match the AOT build. Both use @oven/bun-linux-x64
`1.4.5-canary.20261215.1` reporting `1.5.0-canary.1+835db4a3f`. The control
separates the runtime version and embedded license changes from the effect of
AOT on execution. Build times include asset generation and, for production AOT,
the driver and checksum validation. Compiler download and dependency installation
are excluded.

## Workload

One untimed block and six measured blocks of builds, then one untimed block and
twelve measured blocks of new processes. Each block contains all three variants
with rotating first position. Each process runs alone against a fresh copy of the
same pre-provisioned SQLite data directory. The old executable creates a private
single-opt-in list, 100 synthetic `example.test` subscribers and an ephemeral API
credential. No mail or webhooks are configured.

Readiness runs from spawning via taskset through reading a successful `/health`
body on the OS-assigned port. Idle RSS is Linux VmRSS at readiness, peak is
VmHWM through the end of the workload. Server CPU is child user plus system
time for one complete session including start, warm-up, measured requests and
graceful exit. Each session warms up for 50 cycles and measures another 500.
A cycle makes three sequential authenticated GETs with one outstanding request.

- `/api/lists`
- `/api/subscribers?per_page=25`
- `/api/subscribers?search=reader41`

Every response must be HTTP 200 and match the original fixture response byte
for byte. Request times include reading the body. Throughput includes response
checks. Latency uses 18,000 pooled samples per variant with nearest-rank p95.
Other rows are medians across the measured builds or sessions. Percentage
changes use unrounded values, with the old production build and the canary
control as separate denominators.

## Reproduction

Use a disposable disk-backed TMPDIR, Linux x64, Bun 1.4.5 and taskset.
Adjust affinity in the script and command together on a different CPU topology.
From the change checkout with dependencies installed, run the following.

```sh
set -eu
d=$(mktemp -d "$TMPDIR/email-measure.XXXXXXXX")
trap 'rm -rf "$d"' EXIT
for tree in old new; do
  mkdir "$d/$tree"
  git archive 6ffd83176afcd3460688266447e1659042131e3b | tar -x -C "$d/$tree"
  cp -a node_modules "$d/$tree/"
done
cp package.json "$d/new/"
cp scripts/aot.ts "$d/new/scripts/"
cp assets/licenses/bun-LICENSE.txt "$d/new/assets/licenses/"
(cd "$d/new" && bun run build)
compiler="${XDG_CACHE_HOME:-$HOME/.cache}/iglo.email/1.4.5-canary.20261215.1/x64/bun"
taskset -c 4 bun scripts/aot-measure.ts "$d/old" "$d/new" "$compiler"
```

The JSON contains each build's elapsed milliseconds and bytes and each session's
ready milliseconds, idle and peak MiB, rate in requests/s, CPU milliseconds and
all individual request times in milliseconds.

<details>
<summary>Measured builds and sessions in run order within each variant</summary>

Builds (ms)

```text
old 328.6 329.5 318.8 331.8 336.7 321.3
control 194.8 182.3 177.0 195.6 201.4 179.2
aot 1819.6 1815.2 1806.9 1799.9 1846.0 1833.2
```

Per-session values, including the median and p95 within each session.
The summary above pools the raw latency samples across sessions.

```text
variant ready_ms idle_MiB peak_MiB cpu_ms requests/s median_µs p95_µs
old 405.89 166.41 171.82 967.65 2588.67 259.71 678.27
old 408.43 163.76 170.55 970.26 2585.39 261.34 674.16
old 401.14 165.01 171.28 971.24 2550.03 262.76 681.09
old 420.10 164.77 170.64 976.93 2574.77 261.59 677.44
old 401.03 165.66 169.21 970.06 2574.43 262.18 674.14
old 399.52 167.07 173.29 968.28 2569.70 261.45 673.53
old 405.54 165.30 169.89 975.76 2552.91 261.70 679.51
old 391.36 166.66 169.82 971.52 2562.63 260.59 672.99
old 429.67 163.46 168.60 1014.19 2446.51 269.33 716.41
old 402.24 167.14 173.81 975.05 2561.59 262.27 676.00
old 397.76 165.79 172.40 975.29 2590.57 260.57 663.51
old 406.21 164.14 167.72 983.52 2501.27 265.08 696.50
control 399.20 152.27 218.95 969.73 2533.56 262.08 703.91
control 375.57 153.50 155.40 938.04 2582.37 258.97 668.94
control 403.39 149.95 218.74 970.03 2584.71 259.42 674.12
control 368.07 153.78 155.53 935.19 2583.34 257.76 671.36
control 369.61 153.31 155.05 931.98 2591.68 258.21 667.60
control 376.02 154.41 156.24 937.99 2572.94 257.56 672.73
control 372.52 154.26 155.99 930.97 2589.53 257.25 662.99
control 375.38 154.37 156.02 951.28 2440.85 259.86 699.23
control 385.68 152.52 154.43 943.67 2552.45 259.49 673.53
control 373.51 154.05 155.70 933.79 2587.17 257.52 663.57
control 374.27 153.38 155.08 934.88 2593.22 258.20 667.45
control 371.98 152.73 154.68 938.51 2581.02 259.01 667.54
aot 248.08 122.00 182.46 758.72 2724.27 256.45 671.01
aot 246.14 122.19 182.29 755.25 2723.23 254.33 676.85
aot 255.00 121.71 182.48 746.99 2785.59 251.64 643.50
aot 253.89 122.02 182.48 753.11 2752.75 254.15 653.28
aot 253.12 122.09 182.48 750.22 2732.06 252.28 648.70
aot 255.67 121.71 182.48 749.51 2779.98 250.98 644.50
aot 254.37 122.16 182.55 750.09 2761.51 251.91 649.57
aot 254.15 122.17 182.57 745.45 2785.96 251.43 643.34
aot 247.74 121.14 182.49 749.84 2749.80 252.17 648.99
aot 254.59 122.27 182.39 748.21 2780.96 251.95 645.25
aot 246.86 121.63 182.39 753.50 2734.33 253.43 652.13
aot 247.79 122.37 182.48 745.11 2795.97 251.04 639.39
```

</details>

## Artifact checks

On this host the pinned stable driver produced byte-identical executables with
and without an extra `--aot` flag. The pinned canary advertises AOT in
`build --help` and reported the AOT type check, machine-code compilation and
build ID. Its warnings concerned dynamic regular expressions and LiquidJS
`createRequire`. The isolated AOT renderer fixture passed without enabling
code loading from disk.

The Linux x64 build passed the production contract (58 cases). The arm64
compiler ran inside an arm64 Docker container under QEMU. Both packaged files
passed checksum verification and the two notices matched. Local production
images for linux/amd64 and linux/arm64 each printed 2.5.0 and returned
`{"data":true}` from `/health`. No physical arm64 host was tested. The project
does not target other operating systems or CPU architectures.
