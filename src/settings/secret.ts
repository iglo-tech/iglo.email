// The mask a settings read serves in place of a stored secret, and what it means when it comes back
// (D210). Native: listmonk stores a mask sent back as the new secret.
import { HttpError } from "@/server/response";

export const mask = (value: string | undefined) => "•".repeat(Array.from(value ?? "").length);

/** Whether a value is only the mask, of any length: it stands for the stored secret, never for itself. */
export const isMask = (value: string) => /^•+$/.test(value);

/**
 * The secret a save stores: the submitted one, or the stored one for a blank or a mask. A mask with
 * no stored secret behind it is a 400, since dropping it would silently store none.
 */
export function keptSecret(
  submitted: string | undefined,
  stored: string | undefined,
  label: string,
): string {
  if (submitted && !isMask(submitted)) {
    return submitted;
  }
  if (submitted && !stored) {
    throw new HttpError(
      400,
      `Invalid ${label}: this is the mask of a saved secret, and none is saved here. Enter the secret, or leave it empty.`,
    );
  }
  return stored ?? "";
}
