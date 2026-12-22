// Builds the inbox app (web/inbox, D208) into the embedded assets: hashed scripts, styles and icons,
// and the page, manifest and service worker at fixed names. Called by scripts/assets-build.ts.
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";
import { must } from "@/invariant";

const source = resolve(import.meta.dir, "../web/inbox");
const publicPath = "/inbox/static/";

async function bundle(entrypoint: string, options: Partial<Bun.BuildConfig>) {
  const built = await Bun.build({
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    ...options,
    entrypoints: [join(source, entrypoint)],
  });
  if (!built.success) {
    throw new AggregateError(built.logs, `Building web/inbox/${entrypoint} failed`);
  }
  return built;
}

/** Copies the icons under names that change with their contents, and returns those names. */
async function icons(destination: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const file of (await readdir(join(source, "icons"))).sort()) {
    const { name, ext } = parse(file);
    const hash = Bun.hash(await readFile(join(source, "icons", file))).toString(36);
    const hashed = `${name}-${hash}${ext}`;
    names.set(name, publicPath + hashed);
    await cp(join(source, "icons", file), join(destination, hashed));
  }
  return names;
}

/** Builds into `destination` and returns the npm packages whose code the bundles contain. */
export async function buildInbox(destination: string): Promise<Array<string>> {
  await mkdir(destination, { recursive: true });
  const naming = "[name]-[hash].[ext]";
  const app = await bundle("main.tsx", {
    outdir: destination,
    publicPath,
    splitting: true,
    minChunkSize: 16_384,
    reactCompiler: true,
    plugins: [tailwind],
    metafile: true,
    naming: { entry: naming, chunk: naming, asset: naming },
  });
  const output = (kind: string, extension: string) =>
    publicPath +
    parse(
      must(
        app.outputs.find((item) => item.kind === kind && item.path.endsWith(extension)),
        `inbox ${extension} output`,
      ).path,
    ).base;
  const icon = await icons(destination);
  const iconUrl = (name: string) => must(icon.get(name), `inbox icon ${name}`);

  await bundle("worker/sw.ts", {
    outdir: destination,
    naming: "sw.js",
    format: "iife",
    define: {
      ICON_URL: JSON.stringify(iconUrl("icon-192")),
      BADGE_URL: JSON.stringify(iconUrl("badge-96")),
    },
  });

  const manifest = {
    id: "/inbox/",
    name: "iglo.email inbox",
    short_name: "Inbox",
    description: "Your business email",
    lang: "en",
    start_url: "/inbox/",
    // The sign-in page is outside /inbox/ and must stay in the installed app.
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: iconUrl("icon-192"), sizes: "192x192", type: "image/png" },
      { src: iconUrl("icon-512"), sizes: "512x512", type: "image/png" },
      {
        src: iconUrl("icon-maskable-512"),
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
  await writeFile(join(destination, "manifest.webmanifest"), JSON.stringify(manifest));

  const page = await readFile(join(source, "index.html"), "utf-8");
  const values = new Map(
    Object.entries({
      SCRIPT: output("entry-point", ".js"),
      STYLE: output("asset", ".css"),
      ICON: iconUrl("icon-192"),
      APPLE_ICON: iconUrl("apple-touch-icon"),
    }),
  );
  await writeFile(
    join(destination, "index.html"),
    page.replaceAll(/%([A-Z_]+)%/g, (_, name: string) => must(values.get(name), `%${name}%`)),
  );

  const packages = Object.keys(must(app.metafile, "inbox metafile").inputs)
    .map((path) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1])
    .filter((name) => name !== undefined);
  return [...new Set(packages)].sort();
}
