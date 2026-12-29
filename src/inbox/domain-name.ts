import { asciiDomain, normalizeDomain } from "@/validation/settings";

// normalizeDomain also accepts rule syntax such as *.example.org. A local
// identity must name the exact host, without discarding any prefix or suffix.
export function exactDomain(value: string) {
  const domain = asciiDomain(value);
  if (!domain || /[\s*%/@?#\\:]/u.test(value) || domain !== normalizeDomain(domain)) {
    throw new Error("Invalid local domain");
  }
  return domain;
}

export function addressDomain(address: string) {
  const at = address.lastIndexOf("@");
  if (at <= 0) {
    throw new Error("Invalid local identity");
  }
  return exactDomain(address.slice(at + 1));
}
