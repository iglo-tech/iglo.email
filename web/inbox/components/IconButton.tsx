import { Button, cn, Tooltip } from "@cloudflare/kumo";
import type { Icon } from "@phosphor-icons/react";
import type { ButtonHTMLAttributes, Ref } from "react";

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  readonly label: string;
  readonly icon: Icon;
  /** The key that does the same, shown in the tooltip. */
  readonly shortcut?: string;
  readonly isActive?: boolean;
  readonly weight?: "regular" | "fill";
  readonly iconClassName?: string;
  readonly side?: "top" | "bottom";
  /** Off in a dialog: the tooltip of the focused button would take the first Escape. */
  readonly hasTooltip?: boolean;
  readonly ref?: Ref<HTMLButtonElement>;
}

/** An icon that says what it does, 44 px on a phone. */
export function IconButton({
  label,
  icon: Glyph,
  shortcut,
  isActive = false,
  weight = "regular",
  iconClassName,
  side = "bottom",
  hasTooltip = true,
  className,
  ...props
}: IconButtonProps) {
  const button = (
    <Button
      {...props}
      type="button"
      variant={isActive ? "secondary" : "ghost"}
      shape="square"
      size="sm"
      aria-label={label}
      icon={<Glyph size={18} weight={weight} className={iconClassName} aria-hidden />}
      className={cn("size-8 shrink-0 max-md:size-11", className)}
    />
  );
  return hasTooltip ? (
    <Tooltip content={shortcut ? `${label} (${shortcut})` : label} side={side} asChild>
      {button}
    </Tooltip>
  ) : (
    button
  );
}
