export const prefixHint =
  "Use a dedicated S3 prefix ending in /, such as inbound/. Do not start it with a slash or use backslashes or dot segments.";

export function safeKey(key: string) {
  return (
    Buffer.byteLength(key) <= 1024 &&
    !key.startsWith("/") &&
    !/[\\\p{Cc}]/u.test(key) &&
    !key.split("/").some((part) => part === "." || part === "..")
  );
}

export function validPrefix(prefix: string) {
  return prefix.endsWith("/") && safeKey(prefix) && Buffer.byteLength(prefix) < 1024;
}
