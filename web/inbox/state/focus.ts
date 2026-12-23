// Where the keyboard goes when what it was on leaves the page. The keys for the list and the
// conversation work from anywhere, but Tab and J go on from the focus.

/** Nothing has the focus, or only a notice that is about to close. */
export const isFocusLost = (): boolean =>
  document.activeElement === null ||
  document.activeElement === document.body ||
  document.activeElement.closest("[role=dialog][aria-modal=false]") !== null;

/** Focuses the first of `selector` that is on the screen. */
export function focusShown(selector: string): boolean {
  const shown = [...document.querySelectorAll<HTMLElement>(selector)].find(
    (element) => element.getClientRects().length > 0,
  );
  shown?.focus({ preventScroll: true });
  return shown !== undefined;
}
