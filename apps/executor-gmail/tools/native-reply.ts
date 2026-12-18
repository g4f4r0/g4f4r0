import { parse, serialize } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Message, Part } from "./canary.js";
import { mailbox, mailboxes, subjectText } from "./reply.js";
import { base64Lines, decodeBody, encodeHeader, htmlToText, type google, type Base, type Target } from "./shared.js";

export type QuoteIssue = "unsafe_audience" | "unreadable_envelope" | "draft_parent" | "body_unavailable" | "message_limit" |
  "explicit_envelope";
export interface QuoteHistory {
  readonly status: "included" | "omitted" | "disabled";
  readonly issues: readonly QuoteIssue[];
}
interface Inline {
  readonly mimeType: string;
  readonly filename: string;
  readonly contentId: string;
  readonly data: string;
}
export interface Quote {
  readonly attribution: string;
  readonly plain: string;
  readonly html: string;
  readonly inline: readonly Inline[];
}

export const parentFields = "id,threadId,labelIds,internalDate,payload";
const maxQuotedChars = 2_000_000;
const maxInlineBytes = 15 * 1024 * 1024;
const attributionZone = "Europe/Madrid";
const quoteStyle = "margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex";
const droppedElements = new Set(["script", "style", "head", "title", "meta", "link", "base", "template", "noscript", "iframe",
  "frame", "frameset", "object", "embed", "applet", "form", "svg", "math"]);

/** A header's value when every copy of it is identical, undefined when it is missing or ambiguous. */
const headerValue = (part: Part | undefined, name: string) => {
  const found = [...new Set((part?.headers ?? []).filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value))];
  return found.length === 1 ? found[0] : undefined;
};
const present = (part: Part | undefined, name: string) => (part?.headers ?? []).some((h) => h.name.toLowerCase() === name.toLowerCase());

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const isAttachment = (part: Part) => Boolean(part.filename) ||
  /^\s*attachment/i.test(headerValue(part, "Content-Disposition") ?? "") || part.mimeType?.toLowerCase() === "message/rfc822";

/** The first text part of a type in reading order, skipping attachments and forwarded message parts. */
const textPart = (part: Part | undefined, type: string, depth = 0): Part | undefined => {
  if (!part || depth > 16 || isAttachment(part)) return;
  const mime = part.mimeType?.toLowerCase() ?? "";
  if (mime === type) return part;
  if (!mime.startsWith("multipart/")) return;
  for (const child of part.parts ?? []) {
    const found = textPart(child, type, depth + 1);
    if (found) return found;
  }
};

const inlineParts = (part: Part | undefined, depth = 0): Part[] => !part || depth > 16 ? [] : [
  ...(part.mimeType?.toLowerCase().startsWith("image/") && headerValue(part, "Content-ID") ? [part] : []),
  ...(part.parts ?? []).flatMap((child) => inlineParts(child, depth + 1)),
];

/** The From display name and address, as Gmail shows them in an attribution line. */
const author = (value: string) => {
  const named = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^<]*?))\s*<([^<>\s]+)>\s*$/.exec(value);
  const address = named?.[3] ?? value.trim();
  const name = subjectText((named?.[1]?.replace(/\\(.)/g, "$1") ?? named?.[2] ?? "").trim());
  return { name: name === address ? "" : name, address };
};

/** Gmail's English attribution date, "Thu, Dec 17, 2026 at 3:01 PM", in the mailbox owner's zone. */
export const attributionDate = (instant: number) => {
  const format = (zone: string) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: zone, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
    }).formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
    return `${parts.weekday}, ${parts.month} ${parts.day}, ${parts.year} at ${parts.hour}:${parts.minute}\u202f${parts.dayPeriod}`;
  };
  try {
    return format(attributionZone);
  } catch {
    return format("UTC");
  }
};

/** Keeps a message's body HTML as its recipients received it, without active or document-level content. */
const quotableHtml = (html: string) => {
  const document = parse(html);
  const clean = (node: DefaultTreeAdapterTypes.ParentNode, depth: number) => {
    if (depth > 256) throw new Error("depth");
    node.childNodes = node.childNodes.filter((child) => !("tagName" in child) || !droppedElements.has(child.tagName));
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      child.attrs = child.attrs.filter(({ name, value }) => !/^on/i.test(name) &&
        !(/^(?:href|src|action|formaction|background|xlink:href|poster|cite|longdesc|srcset)$/i.test(name) &&
          /^(?:javascript|vbscript|data:text\/html):?/i.test(value.replace(/[\x00-\x20\x7f]+/g, ""))));
      clean(child, depth + 1);
    }
  };
  clean(document, 0);
  const html_ = document.childNodes.find((node) => "tagName" in node && node.tagName === "html") as DefaultTreeAdapterTypes.Element | undefined;
  const body = html_?.childNodes.find((node) => "tagName" in node && node.tagName === "body") as DefaultTreeAdapterTypes.Element | undefined;
  return body ? serialize(body) : "";
};

const quotedPlain = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")
  .map((line) => line.startsWith(">") ? ">" + line : line ? "> " + line : ">").join("\n");

/**
 * Quotes the message being replied to as Gmail's Reply does: its whole body, signature and the history it already
 * carries, under a Gmail attribution line, with the inline images it shows. The quote is built only when every
 * To, Cc and Bcc of the reply was a visible From, To or Cc of that message, so nobody receives text they had not
 * already received; otherwise nothing is quoted and the status says why.
 */
export const quoteParent = async (ctx: Base, target: Target, base: string, parent: Message, readers: readonly string[],
  read: typeof google): Promise<{ history: QuoteHistory; quote?: Quote }> => {
  const omitted = (issue: QuoteIssue) => ({ history: { status: "omitted" as const, issues: [issue] } });
  const payload = parent.payload;
  if (parent.labelIds?.includes("DRAFT")) return omitted("draft_parent");
  const from = mailboxes(headerValue(payload, "From"));
  const to = present(payload, "To") ? mailboxes(headerValue(payload, "To")) : [];
  const cc = present(payload, "Cc") ? mailboxes(headerValue(payload, "Cc")) : [];
  const audience = readers.map((reader) => mailbox(reader.trim()));
  const self = mailbox(target.email);
  if (from?.length !== 1 || !to || !cc || !self || audience.some((reader) => !reader)) return omitted("unreadable_envelope");
  const visible = new Set([...from, ...to, ...cc, self]);
  if (audience.some((reader) => !visible.has(reader!))) return omitted("unsafe_audience");

  const text = async (part: Part | undefined) => {
    if (!part) return;
    const charset = /\bcharset\s*=\s*"?([^";\s]+)"?/i.exec(headerValue(part, "Content-Type") ?? "")?.[1];
    const data = part.body?.data ?? (part.body?.attachmentId
      ? (await read(ctx, target, `${base}/messages/${encodeURIComponent(parent.id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`)).data
      : undefined);
    return typeof data === "string" ? decodeBody(data, charset) : undefined;
  };
  const [plainSource, htmlSource] = await Promise.all([text(textPart(payload, "text/plain")), text(textPart(payload, "text/html"))]);
  if (!plainSource?.trim() && !htmlSource?.trim()) return omitted("body_unavailable");
  if ((plainSource?.length ?? 0) > maxQuotedChars || (htmlSource?.length ?? 0) > maxQuotedChars) return omitted("message_limit");
  let bodyHtml: string;
  try {
    bodyHtml = htmlSource?.trim() ? quotableHtml(htmlSource)
      : '<div dir="ltr">' + escapeHtml(plainSource!.replace(/\r\n?/g, "\n").replace(/\n+$/, "")).replaceAll("\n", "<br>") + "</div>";
  } catch {
    return omitted("body_unavailable");
  }
  const plain = plainSource?.trim() ? plainSource : htmlToText(htmlSource!);

  const inline: Inline[] = [];
  let bytes = 0;
  for (const part of inlineParts(payload)) {
    const contentId = headerValue(part, "Content-ID")!.trim().replace(/^<|>$/g, "");
    if (!contentId || /[\r\n"<>]/.test(contentId) || !bodyHtml.toLowerCase().includes("cid:" + contentId.toLowerCase())) continue;
    if (inline.some((item) => item.contentId === contentId)) continue;
    bytes += part.body?.size ?? 0;
    if (bytes > maxInlineBytes) return omitted("message_limit");
    const data = part.body?.data ?? (part.body?.attachmentId
      ? (await read(ctx, target, `${base}/messages/${encodeURIComponent(parent.id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`)).data
      : undefined);
    if (typeof data !== "string") return omitted("body_unavailable");
    inline.push({
      mimeType: /^image\/[a-z0-9.+-]+$/i.test(part.mimeType ?? "") ? part.mimeType! : "application/octet-stream",
      filename: (part.filename || "image").replace(/[\r\n"\\]/g, "_"),
      contentId,
      data: data.replaceAll("-", "+").replaceAll("_", "/"),
    });
  }

  const { name, address } = author(headerValue(payload, "From")!);
  const when = Number(parent.internalDate);
  const date = Number.isSafeInteger(when) && when > 0 ? "On " + attributionDate(when) + " " : "";
  const attribution = `${date}${name ? name + " " : ""}<${address}> wrote:`;
  const htmlAttribution = `${escapeHtml(date)}${name ? escapeHtml(name) + " " : ""}&lt;<a href="mailto:${escapeHtml(address)}">` +
    `${escapeHtml(address)}</a>&gt; wrote:<br>`;
  return {
    history: { status: "included", issues: [] },
    quote: {
      attribution,
      plain: attribution + "\n\n" + quotedPlain(plain),
      html: '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">' + htmlAttribution + "</div>" +
        `<blockquote class="gmail_quote" style="${quoteStyle}">` + bodyHtml + "</blockquote></div>",
      inline,
    },
  };
};

const newHtml = (body: string) => '<div dir="ltr">' + body.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")
  .map((line) => line ? "<div>" + escapeHtml(line) + "</div>" : "<div><br></div>").join("") + "</div>";

const boundary = () => "000000000000" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);

/** The MIME body of a reply that quotes its parent: text and HTML alternatives, with the quoted inline images. */
export const quotedReplyMime = (body: string, html: boolean, quote: Quote) => {
  const plain = (html ? htmlToText(body) : body.replace(/\r\n?/g, "\n").replace(/\n+$/, "")) + "\n\n" + quote.plain + "\n";
  const rich = (html ? body : newHtml(body)) + "<br>" + quote.html + "\n";
  const alternative = boundary();
  const alternativePart = [
    `Content-Type: multipart/alternative; boundary="${alternative}"`,
    "",
    `--${alternative}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(plain.replaceAll("\n", "\r\n")),
    `--${alternative}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(rich),
    `--${alternative}--`,
  ];
  if (!quote.inline.length) return alternativePart;
  const related = boundary();
  return [
    `Content-Type: multipart/related; boundary="${related}"`,
    "",
    `--${related}`,
    ...alternativePart,
    ...quote.inline.flatMap((item) => [
      `--${related}`,
      `Content-Type: ${item.mimeType}; name="${encodeHeader(item.filename)}"`,
      `Content-Disposition: inline; filename="${encodeHeader(item.filename)}"`,
      "Content-Transfer-Encoding: base64",
      `Content-ID: <${item.contentId}>`,
      `X-Attachment-Id: ${item.contentId}`,
      "",
      item.data.replace(/=+$/, "").padEnd(Math.ceil(item.data.replace(/=+$/, "").length / 4) * 4, "=").replace(/.{76}/g, "$&\r\n"),
    ]),
    `--${related}--`,
  ];
};
