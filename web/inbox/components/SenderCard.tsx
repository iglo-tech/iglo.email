import { Banner } from "@cloudflare/kumo";
import { CaretDownIcon, InfoIcon, ShieldCheckIcon, ShieldWarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ReactNode } from "react";
import { sameSite } from "@/inbox/site";
import type { MessageLinks, SenderReport } from "@/inbox/types";
import { plural } from "@/web/inbox/lib/format";

const SHOWN_HOSTS = 8;

interface Verdict {
  readonly tone: "error" | "alert" | "plain" | "good";
  readonly title: string;
  readonly text: string;
}

const CAREFUL = "Be careful with links, files and requests for money.";

function verdictOf({ level, domain, claims, unclear_sender: isUnclear }: SenderReport): Verdict {
  const sender = domain || "the address shown";
  switch (level) {
    case "forged": {
      return {
        tone: "error",
        title: `This is probably fake: it doesn't come from ${sender}`,
        text: "Most likely someone else put that address on it. Forwarded mail can look the same. Unless you expected this message, don't open its links or files, and don't give it any data.",
      };
    }
    case "suspicious": {
      return {
        tone: "alert",
        title: `The name shows "${claims}", but this comes from ${sender}`,
        text: `Unless you know ${sender}, treat this as someone pretending to be ${claims}. ${CAREFUL}`,
      };
    }
    case "unverified": {
      return {
        tone: "alert",
        title:
          isUnclear && domain
            ? "Its sender line can't be read as one address, so we can't tell who sent it"
            : domain
              ? `We couldn't verify that this came from ${domain}`
              : "It doesn't show a sender's address, so we can't tell who sent it",
        text: `Someone may be pretending to be this sender. ${CAREFUL}`,
      };
    }
    case "unconfirmed": {
      return {
        tone: "plain",
        title: `We can't confirm that this comes from ${sender}`,
        text: "No check failed, but the one that would prove the address (DMARC) gave no result. If the message asks for money or data, ask the sender another way.",
      };
    }
    case "verified": {
      return {
        tone: "good",
        title: `Confirmed: this comes from ${sender}`,
        text: "That proves the address, not good intentions. Check that it's the domain you expect.",
      };
    }
    case "unchecked": {
      return {
        tone: "plain",
        title: "The sender wasn't checked",
        text: "This message came without check results, as imported mail does.",
      };
    }
  }
}

const RESULTS = { pass: "passed", fail: "failed", none: "no result" } as const;

function Links({ sender, links }: { readonly sender: string; readonly links: MessageLinks }) {
  const { hosts } = links;
  if (hosts.length === 0) {
    return <li>It has no links to websites.</li>;
  }
  return (
    <li>
      Its links lead to{" "}
      <strong className="font-medium">
        {hosts
          .slice(0, SHOWN_HOSTS)
          .map(({ host, count }) => (count > 1 ? `${host} (${count})` : host))
          .join(", ")}
      </strong>
      {hosts.length > SHOWN_HOSTS && ` and ${plural(hosts.length - SHOWN_HOSTS, "other site")}`}
      {sender && !hosts.some(({ host }) => sameSite(host, sender)) && `. None leads to ${sender}`}.
    </li>
  );
}

/**
 * Who sent a message, said outright, with what that rests on. A warning shows its evidence at once;
 * a confirmed sender takes one line.
 */
export function SenderCard({
  sender,
  queryKey,
  loadLinks,
}: {
  readonly sender: SenderReport;
  readonly queryKey: ReadonlyArray<unknown>;
  /** Read once the evidence is open. */
  readonly loadLinks: (signal: AbortSignal) => Promise<MessageLinks>;
}) {
  const { tone, title, text } = verdictOf(sender);
  const isWarning = tone === "error" || tone === "alert";
  const [isOpen, setOpen] = useState(isWarning);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => loadLinks(signal),
    enabled: isOpen,
    staleTime: Infinity,
  });
  const links = query.data;
  const disguised = links?.disguised ?? [];
  const evidence: ReactNode = (
    <ul className="mt-1 list-disc space-y-1 pl-5 break-words">
      {sender.level !== "unchecked" && (
        <li>
          Sender's address (DMARC): {RESULTS[sender.dmarc]}. Sending server (SPF):{" "}
          {RESULTS[sender.spf]}. Signature (DKIM): {RESULTS[sender.dkim]}.
        </li>
      )}
      {sender.reply_to && (
        <li>
          Your answer would go to another address:{" "}
          <strong className="font-medium">{sender.reply_to}</strong>.
        </li>
      )}
      {links && <Links sender={sender.domain} links={links} />}
      {disguised.slice(0, SHOWN_HOSTS).map(({ shown, host }) => (
        <li key={`${shown} ${host}`}>
          A link shows <strong className="font-medium">{shown}</strong>, but leads to{" "}
          <strong className="font-medium">{host}</strong>.
        </li>
      ))}
      {disguised.length > SHOWN_HOSTS && (
        <li>{plural(disguised.length - SHOWN_HOSTS, "more link")} like that.</li>
      )}
      {query.isFetching && <li>Checking its links…</li>}
      {query.isError && !query.isFetching && (
        <li>
          Its links couldn't be checked.{" "}
          <button
            type="button"
            className="font-medium underline"
            onClick={() => void query.refetch()}
          >
            Check again
          </button>
        </li>
      )}
    </ul>
  );
  const details = (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={isOpen}
        className="inline-flex items-center gap-1 rounded font-medium hover:underline max-md:min-h-11"
        onClick={() => setOpen(!isOpen)}
      >
        How we know
        <CaretDownIcon size={12} className={isOpen ? "rotate-180" : undefined} aria-hidden />
      </button>
      {isOpen && evidence}
    </div>
  );
  if (isWarning) {
    return (
      <div data-sender={sender.level}>
        <Banner
          className="mt-3"
          variant={tone}
          icon={<ShieldWarningIcon size={18} weight="fill" aria-hidden />}
          description={
            <>
              <p className="text-base leading-snug font-medium break-words">{title}</p>
              <p className="mt-0.5">{text}</p>
              {details}
            </>
          }
        />
      </div>
    );
  }
  const Icon = tone === "good" ? ShieldCheckIcon : InfoIcon;
  return (
    <div data-sender={sender.level} className="mt-3 flex items-start gap-2 text-sm">
      <Icon
        size={18}
        weight={tone === "good" ? "fill" : "regular"}
        className={`mt-0.5 shrink-0 ${tone === "good" ? "text-kumo-success" : "text-kumo-subtle"}`}
        aria-hidden
      />
      <div className="min-w-0 flex-1 text-kumo-subtle">
        <p className="break-words text-kumo-default">{title}</p>
        {(isOpen || tone === "plain") && <p className="mt-0.5">{text}</p>}
        {details}
      </div>
    </div>
  );
}

/** The warning in a list, before the message is opened. */
export function SenderBadge({ sender }: { readonly sender: SenderReport }) {
  const text = {
    forged: "Probably fake",
    suspicious: "Name doesn't match",
    unverified: "Not verified",
    unconfirmed: "",
    verified: "",
    unchecked: "",
  }[sender.level];
  return text ? (
    <span
      className={`inline-block rounded px-1.5 text-xs font-medium ${
        sender.level === "forged"
          ? "bg-kumo-danger-tint text-kumo-danger"
          : "bg-kumo-warning-tint text-kumo-warning"
      }`}
    >
      {text}
    </span>
  ) : null;
}
