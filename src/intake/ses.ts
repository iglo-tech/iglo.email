import { MAX_RECIPIENTS, parseSns, topicAllowed } from "@/bounces/ses";
import type { SnsClient } from "@/bounces/ses";
import { readSns } from "@/bounces/ses-route";
import type { Verdicts } from "@/inbox/deliver";
import { normalize } from "@/inbox/mime";
import type { Notice } from "@/intake/adapter";
import { safeKey } from "@/intake/s3";
import { HttpError } from "@/server/response";
import type { Settings } from "@/settings/validate";

interface SesFields {
  receipt?: unknown;
  mail?: unknown;
  action?: unknown;
  bucketName?: unknown;
  objectKey?: unknown;
  recipients?: unknown;
  notificationType?: unknown;
  type?: unknown;
  messageId?: unknown;
  timestamp?: unknown;
  status?: unknown;
  dmarcPolicy?: unknown;
  spamVerdict?: unknown;
  virusVerdict?: unknown;
  dkimVerdict?: unknown;
  spfVerdict?: unknown;
  dmarcVerdict?: unknown;
}
function fields(value: unknown): SesFields {
  return value && typeof value === "object" ? value : {};
}

function invalid(): never {
  throw new HttpError(400, "Invalid SES inbound notice.");
}

export function objectId(key: string, prefix: string) {
  const id = key.slice(key.lastIndexOf("/") + 1);
  return key.startsWith(prefix) &&
    safeKey(key) &&
    /^[a-zA-Z0-9_-]{1,256}$/.test(id) &&
    id !== "AMAZON_SES_SETUP_NOTIFICATION"
    ? id
    : null;
}

export async function notification(
  request: Request,
  sns: SnsClient,
  current: () => Settings,
  now: () => Date,
): Promise<Notice | null> {
  const message = parseSns(await readSns(request));
  if (
    !message ||
    message.Type !== request.headers.get("x-amz-sns-message-type") ||
    !(await sns.verify(message))
  ) {
    invalid();
  }
  const settings = current();
  const topics: unknown = settings["inbox.ses_topic_arns"];
  if (!Array.isArray(topics) || !topicAllowed(message.TopicArn, topics)) {
    invalid();
  }
  if (message.Type === "SubscriptionConfirmation") {
    if (!(await sns.confirm(message))) {
      invalid();
    }
    return null;
  }
  if (message.Type === "UnsubscribeConfirmation") {
    return null;
  }
  if (message.Type !== "Notification" || !message.MessageId || !message.Message) {
    invalid();
  }
  let body: unknown;
  try {
    body = JSON.parse(message.Message);
  } catch {
    invalid();
  }
  const receipt = fields(fields(body).receipt);
  const mail = fields(fields(body).mail);
  const action = fields(receipt.action);
  const bucket = action.bucketName;
  const key = action.objectKey;
  const recipients = receipt.recipients;
  if (
    fields(body).notificationType !== "Received" ||
    action.type !== "S3" ||
    typeof bucket !== "string" ||
    !bucket ||
    bucket !== settings["inbox.s3_bucket"] ||
    typeof key !== "string" ||
    !Array.isArray(recipients) ||
    !recipients.length ||
    recipients.length > MAX_RECIPIENTS ||
    recipients.some((r) => typeof r !== "string" || r.length > 512 || !normalize(r))
  ) {
    invalid();
  }
  const id = objectId(key, String(settings["inbox.s3_prefix"]));
  if (!id || id !== mail.messageId) {
    invalid();
  }
  const verdicts: Verdicts = {};
  for (const name of ["spam", "virus", "spf", "dkim", "dmarc"] as const) {
    const status = fields(receipt[`${name}Verdict`]).status;
    if (typeof status === "string") {
      verdicts[name] = status.toUpperCase();
    }
  }
  const policy = fields(receipt.dmarcPolicy).status;
  if (typeof policy === "string") {
    verdicts.policy = policy;
  }
  const time = Date.parse(String(receipt.timestamp ?? mail.timestamp));
  return {
    id,
    bucket,
    key,
    received: Number.isFinite(time) ? new Date(time) : now(),
    recipients: [...new Set(recipients.map(normalize))],
    verdicts,
  };
}

// SES prepends its trace. Never search through a sender's headers for a missing verdict.
export function trace(raw: Uint8Array) {
  const headers =
    new TextDecoder().decode(raw.subarray(0, 256 * 1024)).split(/\r?\n\r?\n/, 1)[0] ?? "";
  const lines = headers.replaceAll(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  let index = /^return-path:/i.test(lines[0] ?? "") ? 1 : 0;
  const received = lines[index++] ?? "";
  const verdicts: Verdicts = {};
  const recipients: Array<string> = [];
  if (!/^received:.*\sby inbound-smtp\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?\s/i.test(received)) {
    return { recipients, verdicts };
  }
  const address = /\sfor\s+<?([^<>\s;]+@[^<>\s;]+)>?\s*(?:;|$)/i.exec(received)?.[1];
  if (address) {
    recipients.push(normalize(address));
  }
  for (const name of ["spam", "virus"] as const) {
    const match = /^x-ses-(spam|virus)-verdict:\s*(\w+)\s*$/i.exec(lines[index] ?? "");
    if (match?.[1]?.toLowerCase() === name && match[2]) {
      verdicts[name] = match[2].toUpperCase();
      index++;
    }
  }
  if (/^received-spf:/i.test(lines[index] ?? "")) {
    index++;
  }
  const auth = lines[index] ?? "";
  if (/^authentication-results:\s*amazonses\.com\s*;/i.test(auth)) {
    for (const result of auth.split(";")) {
      const check = /^\s*(spf|dkim|dmarc)\s*=\s*(\w+)/i.exec(result);
      const name = check?.[1]?.toLowerCase();
      if ((name === "spf" || name === "dkim" || name === "dmarc") && check?.[2]) {
        if (verdicts[name] !== "PASS") {
          verdicts[name] = check[2].toUpperCase();
        }
        if (name === "dmarc") {
          const policy = /\b(?:p|policy)\s*=\s*(reject|quarantine|none)\b/i.exec(result)?.[1];
          if (policy) {
            verdicts.policy = policy;
          }
        }
      }
    }
  }
  return { recipients, verdicts };
}
