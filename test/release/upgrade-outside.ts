// The internet as both releases of the upgrade check see it: the SNS certificate, the S3 bucket SES
// writes to, and a push service. Everything else is refused (test/inbox/internet.ts), and the check
// runs where only loopback exists, so an executable that ignores the proxy reaches nobody.
import { createHmac } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createRealClock } from "@/clock";
import { must } from "@/invariant";
import { CERT, envelope, good } from "@/test/bounces/ses-fixture";
import { imapServer } from "@/test/inbox/imap-server";
import { startInternet } from "@/test/inbox/internet";
import { fakeS3 } from "@/test/intake/fixture";
import { PUBLIC_ADDRESS, pushService } from "@/test/push/fixture";

const clock = createRealClock();
const S3_HOST = "s3.eu-west-1.amazonaws.com";
export const BUCKET = "example-mail";
export const PREFIX = "received-mail/";
export const INBOX_TOPIC = "arn:aws:sns:eu-west-1:123456789012:received";
/** The bucket answers only what these keys signed. */
/** The MAIL FROM of every announced message. */
export const ENVELOPE_SENDER = "ana@example.net";
export const INBOX_SETTINGS = {
  "inbox.enabled": true,
  "inbox.ses_topic_arns": [INBOX_TOPIC],
  "inbox.s3_bucket": BUCKET,
  "inbox.s3_prefix": PREFIX,
  "inbox.s3_keep_days": 30,
  "inbox.s3_region": "eu-west-1",
  "inbox.s3_access_key": "AKIASYNTHETIC0000000",
  "inbox.s3_secret_key": "synthetic-inbox-secret",
};

const hmac = (key: string | Buffer, value: string) =>
  createHmac("sha256", key).update(value).digest();

/** Whether a request carries the signature (AWS version 4) that the stored secret gives it. */
function signed(request: Request) {
  const url = new URL(request.url);
  const header = request.headers.get("authorization") ?? "";
  const inHeader = (name: string) => new RegExp(`${name}=([^, ]+)`).exec(header)?.[1];
  const inQuery = (name: string) => url.searchParams.get(`X-Amz-${name}`);
  const credential = inHeader("Credential") ?? inQuery("Credential") ?? "";
  const names = inHeader("SignedHeaders") ?? inQuery("SignedHeaders") ?? "";
  const [key, ...scope] = credential.split("/");
  const canonical = [
    request.method,
    url.pathname,
    url.search
      .slice(1)
      .split("&")
      .filter((pair) => !pair.startsWith("X-Amz-Signature="))
      .sort()
      .join("&"),
    ...names.split(";").map((name) => `${name}:${request.headers.get(name)?.trim() ?? ""}`),
    "",
    names,
    request.headers.get("x-amz-content-sha256") ?? "UNSIGNED-PAYLOAD",
  ].join("\n");
  const text = [
    "AWS4-HMAC-SHA256",
    request.headers.get("x-amz-date") ?? inQuery("Date") ?? "",
    scope.join("/"),
    new Bun.CryptoHasher("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const secret = scope.reduce<string | Buffer>(
    hmac,
    `AWS4${INBOX_SETTINGS["inbox.s3_secret_key"]}`,
  );
  return (
    key === INBOX_SETTINGS["inbox.s3_access_key"] &&
    hmac(secret, text).toString("hex") === (inHeader("Signature") ?? inQuery("Signature"))
  );
}

export interface Verdicts {
  readonly spam?: string;
  readonly virus?: string;
}

const verdict = (status = "PASS") => ({ status });

/** SES's signed notice that it stored a message for `recipients` in the bucket. */
export function announce(id: string, recipients: ReadonlyArray<string>, verdicts: Verdicts = {}) {
  const now = clock.now().toISOString();
  return envelope(
    { clock },
    {
      TopicArn: INBOX_TOPIC,
      Message: JSON.stringify({
        notificationType: "Received",
        mail: { timestamp: now, messageId: id, source: ENVELOPE_SENDER, destination: recipients },
        receipt: {
          timestamp: now,
          recipients,
          spamVerdict: verdict(verdicts.spam),
          virusVerdict: verdict(verdicts.virus),
          spfVerdict: verdict(),
          dkimVerdict: verdict(),
          dmarcVerdict: verdict(),
          action: {
            type: "S3",
            topicArn: INBOX_TOPIC,
            bucketName: BUCKET,
            objectKey: PREFIX + id,
          },
        },
      }),
    },
  );
}

export async function startOutside(parent: string) {
  const directory = join(parent, "outside");
  await mkdir(directory);
  const s3 = await fakeS3(clock);
  const push = pushService();
  let pushing = true;
  /** Counted on arrival, so a request that is refused or badly signed is one too. */
  const requests = { sns: 0, s3: 0, push: 0 };
  const { hostname, pathname } = new URL(CERT);
  const internet = await startInternet(directory, {
    [hostname]: (request) => {
      requests.sns++;
      return new URL(request.url).pathname === pathname
        ? new Response(good.pem)
        : new Response(null, { status: 404 });
    },
    [S3_HOST]: (request) => {
      requests.s3++;
      if (!signed(request)) {
        return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
      }
      const { pathname: path, search } = new URL(request.url);
      const headers = new Headers();
      for (const name of ["authorization", "range"]) {
        const value = request.headers.get(name);
        if (value !== null) {
          headers.set(name, value);
        }
      }
      return fetch(s3.endpoint + path + search, { method: request.method, headers });
    },
    [PUBLIC_ADDRESS]: async (request) => {
      requests.push++;
      return pushing
        ? must(push.transport.fetch, "push fetch")(new URL(request.url), {
            method: request.method,
            headers: request.headers,
            body: await request.arrayBuffer(),
          })
        : new Response(null, { status: 503 });
    },
  });
  const mailHosts: Array<Awaited<ReturnType<typeof imapServer>>> = [];
  return {
    /** An IMAP server with these folders, which serves until `close`. */
    async mailHost(folders: Parameters<typeof imapServer>[1]) {
      const host = await imapServer(directory, folders);
      mailHosts.push(host);
      return host;
    },
    environment: internet.environment,
    /** What the executables asked for and has no stand-in here. */
    refused: internet.refused,
    s3,
    push,
    /** An original in the bucket, `age` minutes old. */
    put(id: string, raw: string, age = 0) {
      const time = new Date(clock.now().getTime() - age * 60_000).toISOString();
      s3.objects.set(PREFIX + id, { headers: {}, data: Buffer.from(raw), time });
    },
    /** S3 refuses one operation on one object, such as `GET <id>`, as for a missing permission. */
    refuse: (method: "GET" | "DELETE", id: string) =>
      s3.errors.set(`${method} ${PREFIX}${id}`, "AccessDenied"),
    /** Whether the push service takes notifications. */
    takePushes(value: boolean) {
      pushing = value;
    },
    /** The bucket and its refusals as they are now, to be put back later. */
    remember() {
      const objects = [...s3.objects];
      const errors = [...s3.errors];
      return () => {
        s3.objects.clear();
        s3.errors.clear();
        objects.forEach(([key, object]) => s3.objects.set(key, object));
        errors.forEach(([key, error]) => s3.errors.set(key, error));
      };
    },
    /** How many requests each stand-in got so far, and how many went to a host without one. */
    seen: () => ({
      ...requests,
      imap: mailHosts.reduce((sum, host) => sum + host.state.connections, 0),
      elsewhere: internet.refused.length,
    }),
    async close() {
      mailHosts.forEach((host) => host.close());
      await internet.close();
      s3.close();
      await push.close();
    },
  };
}
export type Outside = Awaited<ReturnType<typeof startOutside>>;
