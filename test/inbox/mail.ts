export const TEAM = "team@example.com";

/** A message as it arrives. `headers` are extra lines. */
export const mail = (
  fields: {
    id?: string;
    from?: string;
    to?: string;
    subject?: string;
    headers?: Array<string>;
    html?: string;
    text?: string;
  } = {},
) =>
  [
    `From: ${fields.from ?? "Ana <ana@example.net>"}`,
    `To: ${fields.to ?? TEAM}`,
    `Subject: ${fields.subject ?? "Question"}`,
    ...(fields.id ? [`Message-ID: <${fields.id}>`] : []),
    ...(fields.headers ?? []),
    "MIME-Version: 1.0",
    `Content-Type: text/${fields.html === undefined ? "plain" : "html"}; charset=utf-8`,
    "",
    fields.html ?? fields.text ?? "Hi there",
  ].join("\r\n");
