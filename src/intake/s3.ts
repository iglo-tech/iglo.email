import { S3Client } from "bun";
import type { Clock } from "@/clock";
import { MAX_RAW } from "@/inbox/mime";
import type { Transport } from "@/intake/adapter";
import type { Settings } from "@/settings/validate";

class ConnectionError extends Error {}

function problem(code: unknown, listing: boolean) {
  switch (code) {
    case "InvalidAccessKeyId":
    case "InvalidToken":
    case "InvalidSecurity":
    case "SignatureDoesNotMatch":
      return "S3 rejected the credentials. Check the access key ID and secret.";
    case "AuthorizationHeaderMalformed":
    case "AuthorizationQueryParametersError":
    case "IncorrectEndpoint":
    case "PermanentRedirect":
    case "IllegalLocationConstraintException":
      return "Check the region against the bucket’s region in S3.";
    case "NoSuchBucket":
      return "S3 could not find the bucket. Check the bucket name.";
    case "AccessDenied":
      return listing
        ? "Allow s3:ListBucket for the saved bucket and prefix."
        : "Allow s3:GetObject to read mail under this prefix.";
    default:
      return "Could not reach S3. Check the region and network connection.";
  }
}

export function storage(
  settings: Settings,
  endpoint: string | undefined,
  clock: Clock,
  stop: AbortSignal,
): Transport {
  const bucket = String(settings["inbox.s3_bucket"]);
  const region = String(settings["inbox.s3_region"]);
  const prefix = String(settings["inbox.s3_prefix"]);
  const accessKeyId = String(settings["inbox.s3_access_key"]);
  const secretAccessKey = String(settings["inbox.s3_secret_key"]);
  if (!bucket) {
    throw new ConnectionError("Save the S3 bucket name first.");
  }
  if (!region) {
    throw new ConnectionError("Save the S3 bucket’s region first.");
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new ConnectionError("Save the S3 access key ID and secret first.");
  }
  const client = new S3Client({
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    endpoint:
      endpoint ?? `https://s3.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`,
  });

  async function bounded<T>(listing: boolean, work: (signal: AbortSignal) => Promise<T>) {
    const timer = new AbortController();
    const signal = AbortSignal.any([timer.signal, stop]);
    void clock.sleep(30_000, signal).then(
      () => timer.abort(),
      () => {},
    );
    try {
      signal.throwIfAborted();
      return await Promise.race([
        work(signal),
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new ConnectionError("S3 did not respond in time.")),
            { once: true },
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof ConnectionError) {
        throw error;
      }
      throw new ConnectionError(
        problem(error && typeof error === "object" && "code" in error ? error.code : null, listing),
      );
    } finally {
      timer.abort();
    }
  }

  async function request(key: string, method: "GET" | "DELETE", signal: AbortSignal) {
    if (!key.startsWith(prefix) || !safeKey(key)) {
      throw new ConnectionError("Check the S3 object prefix.");
    }
    const url = client.presign(key, { method, expiresIn: 60 });
    if (decodeURIComponent(new URL(url).pathname) !== `/${bucket}/${key}`) {
      throw new ConnectionError("Check the S3 object prefix.");
    }
    const response = await fetch(url, { method, signal, redirect: "manual", decompress: false });
    if (response.status === (method === "GET" ? 200 : 204)) {
      return response;
    }
    const code = await errorCode(response);
    await response.body?.cancel();
    if (response.status === 404 && code === "NoSuchKey") {
      return null;
    }
    throw new ConnectionError(
      problem(
        code ??
          (response.status === 403
            ? "AccessDenied"
            : response.status === 301
              ? "PermanentRedirect"
              : null),
        false,
      ),
    );
  }
  return {
    list(token) {
      return bounded(true, async () => {
        const query: Bun.S3ListObjectsOptions = { prefix, maxKeys: 1000 };
        if (token) {
          query.continuationToken = token;
        }
        const page = await client.list(query);
        if (
          page.isTruncated &&
          (!page.nextContinuationToken || page.nextContinuationToken === token)
        ) {
          throw new ConnectionError("S3 returned an incomplete listing.");
        }
        return {
          objects: (page.contents ?? []).map((o) => ({
            key: o.key,
            modified: new Date(o.lastModified ?? ""),
          })),
          next: page.isTruncated ? page.nextContinuationToken : undefined,
        };
      });
    },
    read(key) {
      return bounded(false, async (signal) => {
        const response = await request(key, "GET", signal);
        if (!response) {
          return null;
        }
        const size = Number(response.headers.get("content-length") ?? -1);
        if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_RAW || !response.body) {
          await response.body?.cancel();
          throw new ConnectionError("The S3 object has no valid message size (up to 40 MiB).");
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for await (const chunk of response.body) {
          if (offset + chunk.length > size) {
            throw new ConnectionError("S3 returned more bytes than expected.");
          }
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        if (offset !== size) {
          throw new ConnectionError("S3 returned an incomplete message.");
        }
        return bytes;
      });
    },
    remove(key) {
      return bounded(false, async (signal) => {
        await request(key, "DELETE", signal);
      });
    },
  };
}

async function errorCode(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) {
    return null;
  }
  try {
    let text = "";
    while (text.length < 4096) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      text += Buffer.from(chunk.value.subarray(0, 4096 - text.length)).toString("latin1");
      const code = /<Code>(\w+)<\/Code>/.exec(text)?.[1];
      if (code) {
        return code;
      }
    }
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function safeKey(key: string) {
  return (
    Buffer.byteLength(key) <= 1024 &&
    !key.startsWith("/") &&
    !/[\\\p{Cc}]/u.test(key) &&
    !key.split("/").some((part) => part === "." || part === "..")
  );
}

export async function checkConnection(get: () => Transport) {
  try {
    const client = get();
    const { objects } = await client.list();
    const first = objects.find((o) => !o.key.endsWith("/"));
    if (!first) {
      return "S3 listed the prefix. It is empty, so read permission could not be checked.";
    }
    if (!(await client.read(first.key))) {
      return "The listed object disappeared. Check the connection again.";
    }
    return "S3 listed the bucket and read an object successfully.";
  } catch (error) {
    return error instanceof ConnectionError ? error.message : problem(null, true);
  }
}
