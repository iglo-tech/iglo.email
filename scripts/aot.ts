// The stable build driver accepts unknown flags silently. Pin the compiler separately
// and check its binary even on cache hits, before executing it on either platform.
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { packageManager } from "@/../package.json";

export const aotRevision = "1.5.0+9749a871a";
const version = "1.5.0";
const digests = {
  x64: "323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63",
  arm64: "7f88e16aa5cf5a683d25b6896d10f1c9bd3d3c060055f668c309904da4d04a29",
};

async function compiler(arch: keyof typeof digests): Promise<string> {
  const cache = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "iglo.email",
    version,
    arch,
  );
  const binary = join(cache, "bun");
  if (!(await Bun.file(binary).exists())) {
    const name = arch === "x64" ? "bun-linux-x64" : "bun-linux-aarch64";
    const response = await fetch(
      `https://registry.npmjs.org/@oven/${name}/-/${name}-${version}.tgz`,
    );
    if (!response.ok) {
      throw new Error(`Downloading ${name} failed: ${response.status}`);
    }
    const archive = new Bun.Archive(await response.arrayBuffer());
    const entry = (await archive.files("package/bin/bun")).get("package/bin/bun");
    if (!entry) {
      throw new Error(`Missing compiler in ${name}`);
    }
    await mkdir(cache, { recursive: true });
    const staging = await mkdtemp(join(cache, "download-"));
    try {
      const file = join(staging, "bun");
      await Bun.write(file, entry);
      await chmod(file, 0o755);
      await rename(file, binary);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (
    new Bun.CryptoHasher("sha256").update(await Bun.file(binary).arrayBuffer()).digest("hex") !==
    digests[arch]
  ) {
    throw new Error(`AOT compiler checksum mismatch. Remove ${binary} and retry.`);
  }
  return binary;
}

if (import.meta.main) {
  const arch = Bun.argv[2] ?? process.arch;
  if (process.platform !== "linux" || (arch !== "arm64" && arch !== "x64")) {
    throw new Error("AOT requires Linux x64 or arm64");
  }
  const binary = await compiler(arch);
  const output = Bun.argv[2] ? `dist/iglo.email-${arch}` : "dist/iglo.email";
  const args = [
    "build",
    "--compile",
    "--aot",
    "./src/main.ts",
    "./src/inbox/mime-worker.ts",
    "--outfile",
    output,
  ];
  if (arch === process.arch) {
    await $`${binary} ${args}`;
  } else {
    // AOT requires a target-native compiler. Use the same binfmt/QEMU setup
    // as the release smoke test and only allow writes to the build output.
    const image = "oven/bun:" + packageManager.slice(4);
    const { uid, gid } = userInfo();
    await $`docker run --rm --platform linux/${arch === "x64" ? "amd64" : arch} --network none -u ${uid}:${gid} -v ${process.cwd()}:/work:ro -v ${process.cwd()}/dist:/work/dist -v ${binary}:/compiler:ro -w /work --entrypoint /compiler ${image} ${args}`;
  }
}
