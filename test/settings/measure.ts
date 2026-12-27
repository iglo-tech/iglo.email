// Bounded synthetic compiled HTTP workload for M1.2; no external services.
import { resolve } from "node:path";
import { provisionApiUser, withProduction } from "@/test/contract/owned";
import { instanceKeys } from "@/settings/keys";
import { settingsRouter } from "@/test/contract/settings-split";
import { readJson } from "@/test/read-body";
import { instanceClient } from "@/test/settings/instance-client";

const measure = async (count: number, warm: number, action: (i: number) => Promise<void>) => {
  const samples: Array<number> = [];
  for (let i = 0; i < count + warm; i++) {
    const start = performance.now();
    await action(i);
    if (i >= warm) {
      samples.push(performance.now() - start);
    }
  }
  return mean(samples);
};
const admin = { user: "m12-measure-admin", password: "m12-measure-password" };
const mean = (values: Array<number>) => values.reduce((a, b) => a + b, 0) / values.length;
for (let repetition = 1; repetition <= 3; repetition++) {
  await withProduction(
    resolve(process.argv[2] ?? "dist/iglo.email"),
    AbortSignal.timeout(120_000),
    async (origin, _signal, restart) => {
      const credential = await provisionApiUser(origin, admin);
      const headers = {
        Authorization: `Basic ${btoa(`${credential.user}:${credential.token}`)}`,
        "Content-Type": "application/json",
      };
      // B139 (D154): a settings call reaches both sides, the instance keys with the admin's session,
      // as one settings table served them before the split; every other call is a plain fetch.
      const send = settingsRouter({ mode: "normal", baseUrl: origin }, undefined, admin);
      const request = async (path: string, method = "GET", value?: unknown) => {
        const response = await (path.startsWith("/api/settings") ? send : fetch)(origin + path, {
          method,
          headers,
          ...(value === undefined ? {} : { body: JSON.stringify(value) }),
        });
        if (response.status !== 200) {
          throw new Error(`Unexpected HTTP status ${response.status}`);
        }
        return (await readJson<{ data: Record<string, any> }>(response)).data;
      };
      const health = await measure(50, 5, async () => {
        await request("/health");
      });
      const lists = await measure(50, 5, async () => {
        await request("/api/lists");
      });
      const subscriber = await request("/api/subscribers", "POST", {
        email: "measure@example.test",
      });
      const subscribers = await measure(50, 5, async () => {
        await request(`/api/subscribers/${subscriber.id}`);
      });
      const get = await measure(50, 5, async () => {
        await request("/api/settings");
      });
      const snapshot = await request("/api/settings");
      for (const field of ["smtp", "bounce.mailboxes", "messengers"]) {
        for (const item of snapshot[field]) {
          item.password = "";
        }
      }
      for (const field of ["upload.s3.aws_secret_access_key", "bounce.sendgrid_key"]) {
        snapshot[field] = "";
      }
      for (const [field, subfield] of [
        ["bounce.azure", "shared_secret"],
        ["bounce.postmark", "password"],
        ["bounce.forwardemail", "key"],
        ["bounce.lettermint", "key"],
        ["security.oidc", "client_secret"],
      ] as const) {
        snapshot[field][subfield] = "";
      }
      snapshot["security.captcha"].hcaptcha.secret = "";
      // B149d (D167): the full PUT sample is the two halves' writes, each sent directly: the project
      // keys to /api/settings and the instance keys to /api/instance/settings under a session made
      // before the sample. The router's rollback GET and its instance login stay outside it, so the
      // sample measures the writes one M1.2 PUT made, now as two requests.
      const ownHalf = Object.fromEntries(
        Object.entries(snapshot).filter(([name]) => !instanceKeys.has(name)),
      );
      const sharedHalf = Object.fromEntries(
        Object.entries(snapshot).filter(([name]) => instanceKeys.has(name)),
      );
      const instance = await instanceClient(origin, admin);
      const full = await measure(20, 5, async (i) => {
        ownHalf["app.site_name"] = `measure-${i}`;
        const project = await fetch(origin + "/api/settings", {
          method: "PUT",
          headers,
          body: JSON.stringify(ownHalf),
        });
        if (project.status !== 200) {
          throw new Error(`Unexpected project PUT status ${project.status}`);
        }
        await project.arrayBuffer();
        const shared = await instance.call("/api/instance/settings", "PUT", sharedHalf);
        if (shared.status !== 200) {
          throw new Error(`Unexpected instance PUT status ${shared.status}`);
        }
        await shared.arrayBuffer();
      });
      const key = await measure(20, 5, async (i) => {
        await request("/api/settings/app.site_name", "PUT", `key-${i}`);
      });
      const restartMs = await measure(3, 1, async () => {
        await restart();
        await request("/api/settings");
      });
      let sessionCookie = "";
      const sessionLogin = await measure(10, 2, async () => {
        const page = await fetch(origin + "/_/admin/login");
        const nonce = /name="nonce"\s+value="([^"]+)"/.exec(await page.text())?.[1];
        const cookie = page.headers
          .getSetCookie()
          .find((value) => value.startsWith("nonce="))
          ?.split(";", 1)[0];
        if (!nonce || !cookie) {
          throw new Error("Missing synthetic login nonce");
        }
        const response = await fetch(origin + "/_/admin/login", {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
          body: new URLSearchParams({ username: admin.user, password: admin.password, nonce }),
        });
        sessionCookie =
          response.headers
            .getSetCookie()
            .find((value) => value.startsWith("session="))
            ?.split(";", 1)[0] ?? "";
        if (response.status !== 302 || !sessionCookie) {
          throw new Error("Synthetic login failed");
        }
      });
      const sessionRead = await measure(50, 5, async () => {
        const response = await fetch(origin + "/api/profile", {
          headers: { Cookie: sessionCookie },
        });
        if (response.status !== 200) {
          throw new Error("Synthetic session read failed");
        }
        await response.arrayBuffer();
      });
      process.stdout.write(
        `${JSON.stringify({ repetition, health, lists, subscribers, get, full, key, restartMs, sessionLogin, sessionRead })}\n`,
      );
    },
    admin,
    120_000,
  );
}
