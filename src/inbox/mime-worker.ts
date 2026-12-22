import { parseMime } from "@/inbox/mime";
declare const self: Worker;
self.onmessage = async ({ data }: MessageEvent<Uint8Array>) => {
  const mail = await parseMime(data);
  self.postMessage(mail);
};
