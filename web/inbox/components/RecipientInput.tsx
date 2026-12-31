import { cn } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useDeferredValue, useId, useImperativeHandle, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { formatAddress, unique } from "@/inbox/reply";
import type { Address } from "@/inbox/types";
import { isAddress, parseAddresses, takePasted, takeTyped } from "@/web/inbox/lib/addresses";
import type { TakenIn } from "@/web/inbox/lib/addresses";
import { api } from "@/web/inbox/lib/api";
import { displayName } from "@/web/inbox/lib/format";
import { keys } from "@/web/inbox/lib/queries";

export interface RecipientField {
  /** Turns text that was typed and not confirmed into recipients. */
  readonly commit: () => void;
  readonly focus: () => void;
}

interface RecipientInputProps {
  readonly ref?: Ref<RecipientField>;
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
        aria-label={`Remove ${person.name || person.address}`}
        onClick={onRemove}
      >
        <XIcon size={12} aria-hidden />
      </button>
    </li>
  );
}

export function RecipientInput({
  ref,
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
  /** The suggestion chosen with the arrow keys. */
  const [chosen, setChosen] = useState<number | null>(null);
  const wanted = useDeferredValue(text.trim());
  const { data, isPlaceholderData, isFetching } = useQuery({
    queryKey: keys.contacts(slug, mailbox, wanted),
    queryFn: ({ signal }) => api.contacts(slug, wanted, mailbox, signal),
    enabled: isOpen && wanted.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
  const taken = new Set(value.map((person) => person.address.toLowerCase()));
  const found = (data ?? []).filter((person) => !taken.has(person.address.toLowerCase()));
  // While newer ones load, the previous suggestions stay visible but can't be chosen.
  const isCurrent = wanted === text.trim() && !isPlaceholderData;
  const isShown = isOpen && text.trim().length > 0 && found.length > 0;
  const isListed = isShown && isCurrent;
  const typed = parseAddresses(text);
  const isComplete = typed.length > 0 && typed.every((person) => isAddress(person.address));
  const index = chosen ?? (isComplete ? -1 : 0);

  const add = (people: ReadonlyArray<Address>, rest = "") => {
    const fresh = unique(people, taken);
    if (fresh.length > 0) {
      onChange([...value, ...fresh]);
    }
    setText(rest);
    setChosen(null);
  };
  const takeIn = ({ people, rest }: TakenIn) => add(people, rest);
  const removeAt = (position: number) => onChange(value.filter((_, item) => item !== position));

  const commit = () => {
    if (typed.length > 0) {
      add(typed);
    }
  };
  useImperativeHandle(ref, () => ({ commit, focus: () => input.current?.focus() }));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const choice = isListed ? found[index] : undefined;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (isListed) {
          event.preventDefault();
          setChosen(
            event.key === "ArrowDown"
              ? (index + 1) % found.length
              : (index <= 0 ? found.length : index) - 1,
          );
        }
        break;
      case "Enter":
      case "Tab":
        // With Ctrl or Cmd it sends the message.
        if (event.metaKey || event.ctrlKey || event.shiftKey) {
          break;
        }
        if (choice) {
          event.preventDefault();
          add([choice]);
        } else if (event.key === "Enter" && !isComplete && isOpen && (isFetching || !isCurrent)) {
          // The suggestions for this text are about to show.
          event.preventDefault();
        } else if (text.trim()) {
          event.preventDefault();
          commit();
        } else if (event.key === "Enter") {
          event.preventDefault();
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
            aria-activedescendant={isListed && index >= 0 ? `${id}-${index}` : undefined}
            className="w-full bg-transparent py-1 text-sm text-kumo-default outline-none max-md:h-11"
            value={text}
            onFocus={() => setOpen(true)}
            onBlur={() => {
              setOpen(false);
              commit();
            }}
            onChange={(event) => {
              const next = event.target.value;
              setOpen(true);
              takeIn(takeTyped(next));
            }}
            onPaste={(event) => {
              const { selectionStart, selectionEnd } = event.currentTarget;
              const taking = takePasted(
                text.slice(0, selectionStart ?? text.length),
                event.clipboardData.getData("text"),
                text.slice(selectionEnd ?? text.length),
              );
              if (taking) {
                event.preventDefault();
                takeIn(taking);
              }
            }}
            onKeyDown={onKeyDown}
          />
        </li>
      </ul>
      {children}
      {isShown && (
        <ul
          id={`${id}-list`}
          role="listbox"
          aria-label="Suggestions"
          inert={!isListed}
          className="absolute top-full left-4 z-30 -mt-1 max-h-72 w-[min(26rem,calc(100%-2rem))] overflow-y-auto rounded-lg border border-kumo-line bg-kumo-base py-1 shadow-lg md:left-20"
        >
          {found.map((person, position) => (
            <li
              key={person.address}
              id={`${id}-${position}`}
              role="option"
              aria-selected={isListed && position === index}
              className={cn(
                "cursor-pointer px-3 py-1.5 text-sm hover:bg-kumo-tint max-md:py-2.5",
                isListed ? position === index && "bg-kumo-tint" : "opacity-50",
              )}
              onMouseDown={(event) => event.preventDefault()}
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
