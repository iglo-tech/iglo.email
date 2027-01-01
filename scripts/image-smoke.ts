// Builds the Docker image of one platform from dist/docker/<arch>/iglo.email and runs it: --version,
// GET /health from outside and through the image's curl, and Docker's health states. The release
// gate does this for amd64 and release:publish, which compiles the arm64 executable, for arm64
// under QEMU, before it pushes the tag (D148, D223).
//
//   bun scripts/image-smoke.ts <amd64|arm64> <version> <commit>
import { $ } from "bun";

const [arch, version, commit] = process.argv.slice(2);
if ((arch !== "amd64" && arch !== "arm64") || !version || !commit) {
  throw new Error("Usage: bun scripts/image-smoke.ts <amd64|arm64> <version> <commit>");
}
const name = `iglo-gate-smoke-${arch}-${process.pid}`;
const tag = `${name}:${version}`;
const platform = `linux/${arch}`;
// A port other than the image's default shows that its health check follows the setting.
const port = arch === "amd64" ? 9000 : 9080;
const listen = arch === "amd64" ? [] : ["-e", `IGLO_EMAIL_PORT=${port}`];
const timeout = arch === "amd64" ? 60_000 : 180_000;

function expect(what: string, actual: string, expected: string): void {
  if (actual.trim() !== expected) {
    throw new Error(`${what}: expected ${expected}, got ${actual.trim()}`);
  }
  console.log(`${arch} ${what}: ${expected}`);
}

/** Looks every half second until `look` gives `expected`. */
async function until(what: string, expected: string, look: () => Promise<string>): Promise<void> {
  const deadline = Date.now() + timeout;
  let seen = await look();
  while (seen.trim() !== expected && Date.now() < deadline) {
    await Bun.sleep(500);
    seen = await look();
  }
  expect(what, seen, expected);
}
const dockerHealth = (state: "healthy" | "unhealthy") =>
  until("Docker health", state, () =>
    $`docker inspect -f ${"{{.State.Health.Status}}"} ${name}`.text(),
  );

try {
  await $`docker build --quiet --platform ${platform} --build-arg VERSION=${version} --build-arg REVISION=${commit} -t ${tag} .`;
  expect(
    "--version",
    await $`docker run --rm --platform ${platform} ${tag} --version`.text(),
    version,
  );
  expect(
    "exec-form HEALTHCHECK",
    await $`docker image inspect -f ${"{{index .Config.Healthcheck.Test 0}}"} ${tag}`.text(),
    "CMD",
  );
  await $`docker run -d --platform ${platform} --read-only --name ${name} -p 127.0.0.1::${port} ${listen} --health-interval=1s --health-retries=1 -e IGLO_EMAIL_ROOT_URL=http://127.0.0.1 ${tag}`;
  const address = (await $`docker port ${name} ${port}/tcp`.text()).trim().split("\n")[0] ?? "";
  await until("/health", '{"data":true}', () =>
    // Refused until the server listens.
    fetch(`http://${address}/health`, { signal: AbortSignal.timeout(2000) }).then(
      (response) => response.text(),
      String,
    ),
  );
  const inside = (path: string) =>
    $`docker exec ${name} curl -qfsS --max-time 3 http://127.0.0.1:${port}${path}`
      .nothrow()
      .quiet();
  expect("curl /health", (await inside("/health")).text(), '{"data":true}');
  expect("curl /api/health exit code", String((await inside("/api/health")).exitCode), "22");
  await dockerHealth("healthy");
  await $`docker kill -s STOP ${name}`;
  await dockerHealth("unhealthy");
  await $`docker kill -s CONT ${name}`;
  await dockerHealth("healthy");
} finally {
  await $`docker rm -f -v ${name}`.nothrow().quiet();
  await $`docker image rm ${tag}`.nothrow().quiet();
}
expect("containers left", await $`docker ps -aq --filter name=${name}`.text(), "");
expect("images left", await $`docker images -q ${tag}`.text(), "");
