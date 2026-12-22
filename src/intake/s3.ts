import { S3Client } from "bun";
import type { Clock } from "@/clock";
import { MAX_RAW } from "@/inbox/mime";
import { encryptionHint, UnsafeObjectError } from "@/intake/adapter";
import { safeKey, validPrefix, prefixHint } from "@/intake/keys";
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
      return "Check the bucket region in S3, for example eu-west-1.";
    case "NoSuchBucket":
      return "S3 could not find the bucket. Check the bucket name, for example example-mail.";
    case "AccessDenied":
      return listing
        ? "Allow s3:ListBucket for the saved bucket and prefix."
        : "Allow s3:GetObject to read mail under this prefix.";
    default:
      return "Could not reach S3. Check the region (for example eu-west-1) and network connection.";
  }
}

// Bun's native listing has no abort signal. Keep its slot until the native
// promise settles, even if the caller times out or credentials change.
export class ListingSlot {
  private busy = false;

  async list(client: S3Client, query: Bun.S3ListObjectsOptions) {
    if (this.busy) {
      throw new ConnectionError("An S3 listing is still in progress. Try again shortly.");
    }
    this.busy = true;
    try {
      return await client.list(query);
    } finally {
      this.busy = false;
    }
  }
}

export function storage(
  slot: ListingSlot,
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
  if (!validPrefix(prefix)) {
    throw new ConnectionError(prefixHint);
  }
  if (!bucket) {
    throw new ConnectionError("Save the S3 bucket name first, for example example-mail.");
  }
  if (!region) {
    throw new ConnectionError("Save the S3 bucket’s region first, for example eu-west-1.");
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
      if (error instanceof ConnectionError || error instanceof UnsafeObjectError) {
        throw error;
      }
      throw new ConnectionError(
        problem(error && typeof error === "object" && "code" in error ? error.code : null, listing),
      );
    } finally {
      timer.abort();
    }
  }

  async function request(
    key: string,
    method: "GET" | "DELETE",
    signal: AbortSignal,
    probe = false,
  ) {
    if (!key.startsWith(prefix) || !safeKey(key)) {
      throw new ConnectionError("Check the S3 object prefix.");
    }
    const url = client.presign(key, { method, expiresIn: 60 });
    if (decodeURIComponent(new URL(url).pathname) !== `/${bucket}/${key}`) {
      throw new ConnectionError("Check the S3 object prefix.");
    }
    const response = await fetch(url, {
      method,
      signal,
      headers: probe ? { Range: "bytes=0-0" } : {},
      redirect: "manual",
      decompress: false,
    });
    if (response.status === (method === "GET" ? 200 : 204) || (probe && response.status === 206)) {
      if (
        method === "GET" &&
        Array.from(response.headers.keys()).some((name) => name.startsWith("x-amz-meta-x-amz-"))
      ) {
        await response.body?.cancel();
        throw new UnsafeObjectError("encrypted");
      }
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
        const page = await slot.list(client, query);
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
    probe(key) {
      return bounded(false, async (signal) => {
        const response = await request(key, "GET", signal, true);
        await response?.body?.cancel();
        return !!response;
      });
    },
    read(key) {
      return bounded(false, async (signal) => {
        const response = await request(key, "GET", signal);
        if (!response) {
          return null;
        }
        const size = Number(response.headers.get("content-length") ?? -1);
        if (size === 0) {
          await response.body?.cancel();
          throw new UnsafeObjectError("headerless");
        }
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
        // RFC 5322 limits the first line to 998 bytes plus CRLF. A header
        // found later in arbitrary binary data is not evidence of mail.
        const first =
          Buffer.from(bytes.buffer, 0, Math.min(bytes.length, 1000))
            .toString("latin1")
            .split(/\r?\n/, 1)[0] ?? "";
        if (first.length > 998 || !/^[!-9;-~]+:[\t -~\u0080-\u00ff]*$/.test(first)) {
          throw new UnsafeObjectError("headerless");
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

export async function checkConnection(get: () => Transport, encrypted: () => boolean) {
  try {
    const client = get();
    const { objects } = await client.list();
    if (encrypted()) {
      return encryptionHint;
    }
    const first = objects.find(
      (o) => !o.key.endsWith("/") && !o.key.endsWith("AMAZON_SES_SETUP_NOTIFICATION"),
    );
    if (!first) {
      return "S3 listed the prefix but found no mail to test read access. If it looks empty, check the prefix (for example inbound/).";
    }
    if (!(await client.probe(first.key))) {
      return "The listed object disappeared. Check the connection again.";
    }
    return "S3 listed the bucket and read an object successfully.";
  } catch (error) {
    return error instanceof ConnectionError || error instanceof UnsafeObjectError
      ? error.message
      : problem(null, true);
  }
}
