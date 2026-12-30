import { parseSns, topicAllowed } from "@/bounces/ses";
import type { Clock } from "@/clock";
import type { SnsClient } from "@/bounces/ses";
import { readSns } from "@/bounces/ses-route";
import type { Verdicts } from "@/inbox/deliver";
import { normalize, routingAddress } from "@/inbox/mime";
import type { Notice } from "@/intake/adapter";
import { safeKey, validPrefix } from "@/intake/keys";
import { HttpError } from "@/server/response";
import type { Settings } from "@/settings/validate";

interface SesFields {
  receipt?: unknown;
  mail?: unknown;
  action?: unknown;
  bucketName?: unknown;
  objectKey?: unknown;
  kmsKeyArn?: unknown;
  recipients?: unknown;
  notificationType?: unknown;
  type?: unknown;
  messageId?: unknown;
  source?: unknown;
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

export function objectId(key: string, prefix: string) {
  const id = key.slice(key.lastIndexOf("/") + 1);
  return validPrefix(prefix) &&
    key.startsWith(prefix) &&
    safeKey(key) &&
    /^[a-zA-Z0-9_-]{1,256}$/.test(id) &&
    id !== "AMAZON_SES_SETUP_NOTIFICATION"
    ? id
    : null;
}

const refusalHints = {
  action: "Use the S3 action in the SES receipt rule and check the bucket and prefix.",
  raw: "Turn off raw message delivery on the SNS subscription.",
  signature: "Check the SNS signature and timestamp.",
  topic: "Add the receiving topic ARN in Inbox settings.",
  confirmation: "Check the SNS subscription confirmation and try again.",
  recipients: "Check the envelope recipients in the SES receipt rule.",
  oversized: "Use the S3 action and keep SNS notifications within 256 KiB.",
};
type Refusal = keyof typeof refusalHints;

export function createRefusalLog(clock: Clock, attention: (line: string) => void) {
  const next = new Map<Refusal, number>();
  return (reason: Refusal) => {
    const now = clock.now().getTime();
    if (now >= (next.get(reason) ?? -Infinity)) {
      next.set(reason, now + 60 * 60_000);
      attention("Refused SES inbound notice. " + refusalHints[reason]);
    }
  };
}

function sesTime(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }
  try {
    return Temporal.Instant.from(value);
  } catch {
    return null;
  }
}

export async function notification(
  request: Request,
  sns: SnsClient,
  current: () => Settings,
  refused: (reason: Refusal) => void,
): Promise<Notice | null> {
  function invalid(reason: Refusal = "action"): never {
    refused(reason);
    throw new HttpError(400, "Invalid SES inbound notice.");
  }
  const message = parseSns(
    await readSns(request).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 413) {
        refused("oversized");
      }
      throw error;
    }),
  );
  if (!message?.Type) {
    invalid("raw");
  }
  if (
    message.Type !== request.headers.get("x-amz-sns-message-type") ||
    !(await sns.verify(message))
  ) {
    invalid("signature");
  }
  const settings = current();
  const topics: unknown = settings["inbox.ses_topic_arns"];
  if (!Array.isArray(topics) || !topicAllowed(message.TopicArn, topics)) {
    invalid("topic");
  }
  if (message.Type === "SubscriptionConfirmation") {
    if (!(await sns.confirm(message))) {
      invalid("confirmation");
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
    typeof key !== "string"
  ) {
    invalid();
  }
  if (
    !Array.isArray(recipients) ||
    !recipients.length ||
    recipients.some((r) => typeof r !== "string" || r.length > 512 || !normalize(r))
  ) {
    invalid("recipients");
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
  const policy = receipt.dmarcPolicy;
  if (typeof policy === "string") {
    verdicts.policy = policy;
  }
  // The envelope MAIL FROM; a missing or unusable source leaves no envelope sender.
  const envelopeFrom =
    typeof mail.source === "string" && mail.source.length <= 512 && normalize(mail.source)
      ? routingAddress(mail.source)
      : "";
  // Only mail.timestamp establishes arrival. Action and publication times bound the displayed date.
  const sent = sesTime(message.Timestamp);
  const arrived = sesTime(mail.timestamp);
  return {
    id,
    bucket,
    key,
    received: new Date(
      Math.min(
        arrived?.epochMilliseconds ?? Infinity,
        sesTime(receipt.timestamp)?.epochMilliseconds ?? Infinity,
        sent?.epochMilliseconds ?? Date.parse(message.Timestamp ?? ""),
      ),
    ),
    unknownReceipt: !arrived || !sent || Temporal.Instant.compare(arrived, sent) > 0,
    recipients: [...new Set(recipients.map(routingAddress))],
    encrypted: Boolean(action.kmsKeyArn),
    verdicts,
    envelopeFrom,
  };
}

export function sweepHeaders(raw: Uint8Array) {
  let start = 0;
  let fields = 0;
  // At most Return-Path, Received, two verdicts, Received-SPF and Authentication-Results.
  let traceEnd = raw.length;
  while (start < raw.length) {
    const lf = raw.indexOf(10, start);
    const end = lf === -1 ? raw.length : lf;
    if (end === start || (end === start + 1 && raw[start] === 13)) {
      break;
    }
    if (raw[start] !== 32 && raw[start] !== 9 && ++fields === 7) {
      traceEnd = start;
    }
    start = end + 1;
  }
  return { headers: raw.subarray(0, start), ...trace(raw.subarray(0, Math.min(start, traceEnd))) };
}

// SES prepends its trace. Never search through a sender's headers for a missing verdict.
function trace(raw: Uint8Array) {
  const headers = new TextDecoder().decode(raw);
  const lines = headers.replaceAll(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  let index = /^return-path:/i.test(lines[0] ?? "") ? 1 : 0;
  const received = lines[index++] ?? "";
  const verdicts: Verdicts = {};
  const recipients: Array<string> = [];
  if (
    !/^received:.*\sby inbound-smtp\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?\s+with (?:E?SMTP\w*) id [\w-]+(?:\s|;)/i.test(
      received,
    )
  ) {
    return { recipients, verdicts };
  }
  const address = /\sfor\s+<?((?:[^<>\s;@"\\]|"(?:[^"\\]|\\.)*")+@[^<>\s;@"]+)>?\s*(?:;|$)/i.exec(
    received,
  )?.[1];
  if (address) {
    recipients.push(routingAddress(address));
  }
  for (const name of ["spam", "virus"] as const) {
    const match = /^x-ses-(spam|virus)-verdict:\s*(\w+)\s*$/i.exec(lines[index] ?? "");
    if (match?.[1]?.toLowerCase() === name && match[2]) {
      verdicts[name] = match[2].toUpperCase();
      index++;
    }
  }
  const receivedSpf = /^received-spf:/i.test(lines[index] ?? "");
  if (receivedSpf) {
    index++;
  }
  const auth = lines[index] ?? "";
  if (/^authentication-results:\s*amazonses\.com\s*;/i.test(auth)) {
    for (const result of results(auth)) {
      const check = /^\s*(spf|dkim|dmarc)\s*=\s*(\w+)(?=\s|\(|$)/i.exec(result);
      const name = check?.[1]?.toLowerCase();
      if ((name === "spf" || name === "dkim" || name === "dmarc") && check?.[2]) {
        const status = check[2].toUpperCase();
        // A bare Authentication-Results immediately after Received could be the
        // sender's first header when SES supplied no checks.
        if (status === "PASS" && !receivedSpf && !(verdicts.spam && verdicts.virus)) {
          continue;
        }
        if (name === "dkim") {
          if (verdicts.dkim !== "PASS") {
            verdicts.dkim = status;
          }
        } else {
          verdicts[name] =
            verdicts[name] === undefined || verdicts[name] === status ? status : "FAIL";
        }
        if (name === "dmarc" && status === "FAIL") {
          const policy = /\b(?:p|policy)\s*=\s*(reject|quarantine|none)\b/i.exec(result)?.[1];
          if (policy && policy.toLowerCase() !== "none") {
            verdicts.policy = policy;
          }
        }
      }
    }
  }
  return { recipients, verdicts };
}

// Authentication-Results can echo a quoted envelope sender or a nested comment.
// Only top-level semicolons start a result.
function* results(header: string) {
  let quote = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === "\\" && (quote || depth)) {
      i++;
    } else if (ch === '"' && !depth) {
      quote = !quote;
    } else if (!quote) {
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        if (!depth) {
          return;
        }
        depth--;
      } else if (ch === ";" && !depth) {
        yield header.slice(start, i);
        start = i + 1;
      }
    }
  }
  if (!quote && !depth) {
    yield header.slice(start);
  }
}
