// The stable build driver accepts unknown flags silently. Pin the compiler separately
// and check its binary even on cache hits, before executing it on either platform.
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { packageManager } from "@/../package.json";

export const aotRevision = "1.5.0-canary.1+835db4a3f";
const version = "1.4.5-canary.20261215.1";
const digests = {
  x64: "97cdbff569f97e8b4d06e45d0b18f8ec1abba7c688b8236c91f87a3a0febe833",
  arm64: "1dffd66829b24b3de08d7288fe4f92e71d2090ed4752755d87b780e5d46c7eb3",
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
  const args = ["build", "--compile", "--aot", "./src/main.ts", "--outfile", output];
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
