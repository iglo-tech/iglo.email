import { cn } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useDeferredValue, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { Address } from "@/inbox/types";
import { formatAddress, isAddress, parseAddresses } from "@/web/inbox/lib/addresses";
import { api } from "@/web/inbox/lib/api";
import { displayName } from "@/web/inbox/lib/format";
import { keys } from "@/web/inbox/lib/queries";

interface RecipientInputProps {
  readonly label: string;
  readonly slug: string;
  readonly mailbox: string;
  readonly value: ReadonlyArray<Address>;
  readonly onChange: (value: ReadonlyArray<Address>) => void;
  readonly autoFocus?: boolean;
  readonly isDisabled?: boolean;
  readonly children?: ReactNode;
}

function Chip({
  person,
  onEdit,
  onRemove,
}: {
  readonly person: Address;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const isValid = isAddress(person.address);
  return (
    <li
      className={cn(
        "flex max-w-full items-center rounded-md border text-sm",
        isValid
          ? "border-kumo-line bg-kumo-tint text-kumo-default"
          : "border-kumo-danger bg-kumo-danger-tint text-kumo-danger",
      )}
    >
      <button
        type="button"
        className="min-w-0 truncate py-0.5 pl-2 max-md:h-11 max-md:pl-3"
        title={isValid ? formatAddress(person) : "This isn't a full email address"}
        aria-label={`${isValid ? "" : "Not a full email address: "}${formatAddress(person)}. Edit`}
        onClick={onEdit}
      >
        {displayName(person) === person.address.split("@")[0]
          ? person.address
          : displayName(person)}
      </button>
      <button
        type="button"
        className="grid shrink-0 place-items-center px-1.5 py-1 text-kumo-subtle hover:text-kumo-default max-md:size-11"
        aria-label={`Remove ${displayName(person)}`}
        onClick={onRemove}
      >
        <XIcon size={12} aria-hidden />
      </button>
    </li>
  );
}

export function RecipientInput({
  label,
  slug,
  mailbox,
  value,
  onChange,
  autoFocus = false,
  isDisabled = false,
  children,
}: RecipientInputProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [isOpen, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const wanted = useDeferredValue(text.trim());
  const { data } = useQuery({
    queryKey: keys.contacts(slug, mailbox, wanted),
    queryFn: ({ signal }) => api.contacts(slug, wanted, mailbox, signal),
    enabled: isOpen && wanted.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
  const taken = new Set(value.map((person) => person.address.toLowerCase()));
  const found = (data ?? []).filter((person) => !taken.has(person.address.toLowerCase()));
  const isListed = isOpen && text.trim().length > 0 && found.length > 0;

  const add = (people: ReadonlyArray<Address>) => {
    const fresh = people.filter((person) => !taken.has(person.address.toLowerCase()));
    if (fresh.length > 0) {
      onChange([...value, ...fresh]);
    }
    setText("");
    setIndex(0);
  };
  const removeAt = (position: number) => onChange(value.filter((_, item) => item !== position));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const choice = isListed ? found[Math.min(index, found.length - 1)] : undefined;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (isListed) {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setIndex((index + step + found.length) % found.length);
        }
        break;
      case "Enter":
      case "Tab":
        // With Ctrl or Cmd it sends the message.
        if (event.metaKey || event.ctrlKey || event.shiftKey) {
          break;
        }
        if (choice && !isAddress(text.trim())) {
          event.preventDefault();
          add([choice]);
        } else if (text.trim()) {
          event.preventDefault();
          add(parseAddresses(text));
        } else if (event.key === "Enter") {
          event.preventDefault();
        }
        break;
      case ",":
      case ";":
        if (text.trim() && !text.startsWith('"')) {
          event.preventDefault();
          add(parseAddresses(text));
        }
        break;
      case "Backspace":
        if (!text && value.length > 0) {
          removeAt(value.length - 1);
        }
        break;
      case "Escape":
        if (isListed) {
          event.stopPropagation();
          setOpen(false);
        }
        break;
      default:
    }
  };

  return (
    <div className="relative flex items-start gap-2 border-b border-kumo-line px-4 py-1.5 md:px-6">
      <label htmlFor={id} className="w-14 shrink-0 py-1.5 text-sm text-kumo-subtle max-md:py-3.5">
        {label}
      </label>
      <ul
        className="flex min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5 py-0.5"
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            input.current?.focus();
          }
        }}
      >
        {value.map((person, position) => (
          <Chip
            key={`${person.address}-${position}`}
            person={person}
            onRemove={() => {
              removeAt(position);
              input.current?.focus();
            }}
            onEdit={() => {
              removeAt(position);
              setText(formatAddress(person));
              input.current?.focus();
            }}
          />
        ))}
        <li className="min-w-20 flex-1 max-md:min-w-8">
          <input
            ref={input}
            id={id}
            type="text"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus={autoFocus}
            disabled={isDisabled}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={isListed}
            aria-controls={`${id}-list`}
            aria-activedescendant={isListed ? `${id}-${index}` : undefined}
            className="w-full bg-transparent py-1 text-sm text-kumo-default outline-none max-md:h-11"
            value={text}
            onFocus={() => setOpen(true)}
            onBlur={() => {
              setOpen(false);
              if (text.trim()) {
                add(parseAddresses(text));
              }
            }}
            onChange={(event) => {
              const next = event.target.value;
              setOpen(true);
              setIndex(0);
              setText(next);
            }}
            onPaste={(event) => {
              const people = parseAddresses(event.clipboardData.getData("text"));
              if (people.length > 1 || (people[0] && isAddress(people[0].address))) {
                event.preventDefault();
                add(people);
              }
            }}
            onKeyDown={onKeyDown}
          />
        </li>
      </ul>
      {children}
      {isListed && (
        <ul
          id={`${id}-list`}
          role="listbox"
          aria-label="Suggestions"
          className="absolute top-full left-4 z-30 -mt-1 max-h-72 w-[min(26rem,calc(100%-2rem))] overflow-y-auto rounded-lg border border-kumo-line bg-kumo-base py-1 shadow-lg md:left-20"
        >
          {found.map((person, position) => (
            <li
              key={person.address}
              id={`${id}-${position}`}
              role="option"
              aria-selected={position === index}
              className={cn(
                "cursor-pointer px-3 py-1.5 text-sm max-md:py-2.5",
                position === index && "bg-kumo-tint",
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setIndex(position)}
              onClick={() => add([person])}
            >
              <span className="block truncate text-kumo-default">{displayName(person)}</span>
              <span className="block truncate text-xs text-kumo-subtle">{person.address}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
