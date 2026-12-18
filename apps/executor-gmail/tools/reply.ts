import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { ComposeInput, Message, Part } from "./canary.js";
import { decodeBody, type google, mapLimit, type Base, type Target } from "./shared.js";

export const replyEnvelopeFields = "id,threadId,labelIds,internalDate,payload(headers)";
const gmailId = /^[a-z0-9_-]{1,128}$/i;
const maxMessages = 12;
const maxPartBytes = 256 * 1024;
const maxQuoteChars = 24_000;
const maxMessageChars = 4_000;
const pilotTrailLimit = 4;
const pilotThreadLimit = 64;
const pilotQuoteLimit = 1_600;

export class ReplyReadLimit extends Error {}

export const unsafeReplyText = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

const values = (part: Part | undefined, name: string) =>
  (part?.headers ?? []).filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value);
const unique = (part: Part | undefined, name: string) => {
  const entries = values(part, name);
  return entries.length <= 1 ? entries[0] ?? "" : undefined;
};
const has = (part: Part | undefined, pattern: RegExp) => part?.headers?.some((h) => pattern.test(h.name)) ?? false;

const atom = /^[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const mailbox = (value: string) => {
  if (/[\x00-\x1f\x7f]/.test(value) || value.length > 1024) return;
  const named = /^(?:"[^"\\]*" *|[^<>,":;\\]*)<([^<>]+)>$/.exec(value);
  const address = named?.[1] ?? value;
  if (address.length > 254 || !atom.test(address)) return;
  const [local, domain] = address.split("@") as [string, string];
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..") ||
      domain.split(".").some((label) => label.length > 63 || label.startsWith("-") || label.endsWith("-"))) return;
  return local + "@" + domain.toLowerCase();
};
const mailboxes = (value: string | undefined) => {
  if (value === undefined || value.length > 8192 || /[\r\n]/.test(value)) return;
  if (!value.trim()) return [];
  const list = value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((entry) => mailbox(entry.trim()));
  if (list.some((address) => !address)) return;
  return [...new Set(list as string[])];
};
const explicitMailboxes = (field: string, entries: readonly string[] | undefined) =>
  (entries ?? []).map((entry) => {
    const address = mailbox(entry.trim());
    if (!address) throw new Error("Pass one valid mailbox per " + field + " entry.");
    return address;
  });

const messageId = (value: string | undefined) =>
  value && value.length <= 255 && /^<[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]+@[a-z0-9.-]+>$/i.test(value) ? value : undefined;
const ancestryId = (message: Message) => {
  const replyTo = unique(message.payload, "In-Reply-To");
  if (replyTo !== "") return messageId(replyTo);
  const references = unique(message.payload, "References");
  return references && references.length <= 8192 ? messageId(references.trim().split(/\s+/).at(-1)) : undefined;
};
const pilotAncestryId = (message: Message) => {
  const direct = messageId(unique(message.payload, "In-Reply-To"));
  const references = unique(message.payload, "References");
  if (!direct || references === undefined || references.length > 8192) return;
  if (!references) return direct;
  const chain = references.trim().split(/\s+/);
  if (chain.length <= 24 && chain.every(messageId) && new Set(chain).size === chain.length && chain.at(-1) === direct) return direct;
};
const sameEnvelope = (a: Message, b: Message) => {
  const headers = (message: Message) => (message.payload?.headers ?? [])
    .map(({ name, value }) => JSON.stringify([name.toLowerCase(), value])).sort();
  return a.id === b.id && a.threadId === b.threadId && a.internalDate === b.internalDate &&
    JSON.stringify([...(a.labelIds ?? [])].sort()) === JSON.stringify([...(b.labelIds ?? [])].sort()) &&
    JSON.stringify(headers(a)) === JSON.stringify(headers(b));
};
const ownId = (message: Message) => messageId(unique(message.payload, "Message-ID"));
const timestamp = (message: Message) => Number(message.internalDate);
const validDate = (message: Message) => Number.isSafeInteger(timestamp(message)) && timestamp(message) > 0 && timestamp(message) <= 8.64e15;
const forward = /^(?:\s*re:\s*)*\s*(?:fw(?:d)?|wg|tr|rv|enc|vs):/i;
const forwardedBody = /^\s*(?:-{5,}.*-{3,}\s*$|-{2,}\s*(?:forwarded message|original message)\b|begin forwarded message:)/i;
const blockHtml = new Set(["div", "p", "li", "ul", "ol", "pre"]);
const simpleHtml = new Set(["html", "head", "body", "br", "strong", "b", "em", "i", "u", "span", "code", "s", ...blockHtml]);
const quoteClass = /^(?:gmail_quote(?:_container)?|gmail_attr|yahoo_quoted|moz-cite-prefix|protonmail_quote|skiff_quote)$/i;
type HistoryIssue = "explicit_envelope" | "unsafe_ancestry" | "ancestry_unavailable" | "message_limit" |
  "embedded_history_omitted" | "body_unavailable" | "unverifiable_body" | "divergent_alternatives" | "quote_shortened" |
  "attachments_omitted" | "signature_omitted";
type Authored = { text: string; issue?: HistoryIssue; signature?: boolean; signoff?: string };
const signatureDelimiter = /^--[ ]?$/;
const signatureMarker = (name: string, value: string) => name === "data-smartmail" || (name === "class" && /gmail_signature/i.test(value));
const paragraphs = (text: string) => text.trim().split(/\n\s*\n/).map((paragraph) => paragraph.trim().split(/\s+/).join(" ")).join("\n\n");

const authoredHtml = (html: string, lenient = false): Authored => {
  let invalid = false;
  const doc = parse(html, {
    scriptingEnabled: true,
    onParseError: (error) => { if (error.code !== "missing-doctype") invalid = true; },
  });
  let text = "";
  let boundary = false;
  let prefix = false;
  let signature = false;
  let inside = false;
  let lead = "";
  const line = () => { if (!boundary && text && !text.endsWith("\n")) text += "\n"; };
  const leadLine = () => { if (lead && !lead.endsWith("\n")) lead += "\n"; };
  const walk = (node: DefaultTreeAdapterTypes.Node, depth: number): void => {
    if (invalid || depth > 128) { invalid = true; return; }
    if ("value" in node && inside) lead += node.value.replaceAll("\u00a0", " ");
    if ("value" in node && !boundary && !inside) {
      if ((prefix || signature) && node.value.trim()) { invalid = true; return; }
      text += node.value.replaceAll("\u00a0", " ");
    }
    if ("tagName" in node) {
      if (!inside && (node.tagName === "blockquote" || node.tagName === "hr" || node.attrs.some(({ name, value }) =>
        name === "class" && value.trim().split(/[ \t\n\f\r]+/).every((token) => quoteClass.test(token))))) boundary = true;
      if (["style", "script", "link", "template", "base", "meta", "noscript"].includes(node.tagName) ||
          node.attrs.some(({ name }) => (boundary || inside ? /^on/i : /^(?:style|on.*)$/i).test(name))) {
        invalid = true;
        return;
      }
      if (!boundary && node.attrs.some(({ name, value }) => signatureMarker(name, value))) {
        const [child, ...rest] = node.childNodes;
        if (!prefix && !signature && node.tagName === "span" && node.attrs.length === 1 && node.attrs[0]!.name === "class" &&
            node.attrs[0]!.value === "gmail_signature_prefix" && !rest.length && child && "value" in child && signatureDelimiter.test(child.value)) {
          prefix = true;
          return;
        }
        if (!signature && node.tagName === "div" && node.attrs.every(({ name, value }) => name === "dir" ? /^(?:ltr|rtl|auto)$/.test(value)
              : (name === "class" || name === "data-smartmail") && value === "gmail_signature") &&
            (lenient ? node.attrs.some(({ name }) => name === "class") : node.attrs.filter(({ name }) => name !== "dir").length === 2)) {
          signature = true;
          inside = true;
          for (const child of node.childNodes) walk(child, depth + 1);
          inside = false;
          return;
        }
        invalid = true;
        return;
      }
      if (inside) {
        if (node.tagName === "br") { lead += "\n"; return; }
        if (blockHtml.has(node.tagName)) leadLine();
        for (const child of node.childNodes) walk(child, depth + 1);
        if (blockHtml.has(node.tagName)) leadLine();
        return;
      }
      if (!boundary && (prefix || signature) && node.tagName !== "br") { invalid = true; return; }
      if (!boundary && (!simpleHtml.has(node.tagName) || node.attrs.some(({ name, value }) => name === "dir"
        ? !/^(?:ltr|rtl|auto)$/.test(value) : node.tagName !== "br" || name !== "clear" || value !== "all"))) {
        invalid = true;
        return;
      }
      if (node.tagName === "br") { if (!boundary) text += "\n"; return; }
      if (blockHtml.has(node.tagName)) line();
    }
    if ("childNodes" in node) for (const child of node.childNodes) walk(child, depth + 1);
    if ("tagName" in node && blockHtml.has(node.tagName)) line();
  };
  walk(doc, 0);
  if (invalid || (prefix && !signature)) return { text: "", issue: "unverifiable_body" };
  const leadLines = lead.split("\n");
  const inner = leadLines.findIndex((entry) => signatureDelimiter.test(entry));
  const signoff = inner > 0 ? leadLines.slice(0, inner).join("\n").trim() : "";
  const result = { ...authoredText(text), ...(signature ? { signature, ...(signoff ? { signoff } : {}) } : {}) };
  return boundary ? { ...result, issue: "embedded_history_omitted" } : result;
};

const authoredText = (text: string): Authored => {
  if (unsafeReplyText.test(text.replace(/[\t\r\n]/g, ""))) {
    return { text: "", issue: "unverifiable_body" };
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.some((line, i) => forwardedBody.test(line) ||
    (/^\s*from:\s+.+/i.test(line) && lines.slice(i + 1, i + 6).some((next) => /^\s*(?:sent|date|to|subject):\s+/i.test(next))))) {
    return { text: "", issue: "unverifiable_body" };
  }
  const boundary = lines.findIndex((line) => /^\s*>/.test(line));
  if (boundary < 0) {
    const body = lines.join("\n").trim();
    return body ? { text: body } : { text: "", issue: "body_unavailable" };
  }
  let end = boundary;
  while (end > 0 && !lines[end - 1]?.trim()) end--;
  if (/:\s*$/.test(lines[end - 1] ?? "")) {
    end--;
    while (end > 0 && lines[end - 1]?.trim()) end--;
  }
  return { text: lines.slice(0, end).join("\n").trim(), issue: "embedded_history_omitted" };
};

const authoredBody = (part: Part | undefined, depth = 0, pilot = false): Authored => {
  if (!part) return { text: "", issue: "body_unavailable" };
  if (part.body?.attachmentId) return { text: "", issue: pilot ? "attachments_omitted" : "body_unavailable" };
  if (depth > 16 || part.filename || /attachment|filename\s*=/i.test(unique(part, "Content-Disposition") ?? "attachment") ||
      has(part, /^Content-ID$/i)) return { text: "", issue: "unverifiable_body" };
  const type = part.mimeType?.toLowerCase();
  if (type === "multipart/mixed") return pilot ? { text: "", issue: "attachments_omitted" } : authoredBody(part.parts?.[0], depth + 1);
  if (type === "multipart/related" && !pilot) {
    const [root, ...inline] = part.parts ?? [];
    if (!root || /;\s*start\s*[*=]/i.test(unique(part, "Content-Type") ?? ";start=") || inline.some((item) => /^(?:text|multipart)\//i.test(item.mimeType ?? "") || item.parts?.length || !item.body?.attachmentId)) {
      return { text: "", issue: "unverifiable_body" };
    }
    return authoredBody(root, depth + 1);
  }
  if (type === "multipart/alternative") {
    const variants = part.parts ?? [];
    const html = variants.filter((item) => item.mimeType === "text/html");
    const plain = variants.filter((item) => item.mimeType === "text/plain");
    if (html.length > 1 || plain.length > 1 || html.length + plain.length !== variants.length) {
      return { text: "", issue: "unverifiable_body" };
    }
    const rendered = authoredBody(html[0], depth + 1, pilot);
    const textual = authoredBody(plain[0], depth + 1, pilot);
    if (html.length === 0) return textual;
    if (plain.length === 0) return rendered;
    if (!rendered.text) return rendered;
    if (!textual.text) return textual;
    const lines = textual.text.split("\n");
    const delimiter = rendered.signature ? lines.findIndex((line) => signatureDelimiter.test(line)) : lines.length;
    if (!pilot && rendered.signature && delimiter < 0) {
      const plainParagraphs = paragraphs(textual.text).split("\n\n");
      const htmlParagraphs = paragraphs(rendered.text).split("\n\n");
      return rendered.issue === textual.issue && !rendered.signoff && htmlParagraphs.length < plainParagraphs.length &&
        htmlParagraphs.every((paragraph, i) => paragraph === plainParagraphs[i]) ? rendered : { text: "", issue: "divergent_alternatives" };
    }
    const authored = paragraphs(lines.slice(0, delimiter).join("\n"));
    const signoff = rendered.signoff ? paragraphs(rendered.signoff) : "";
    if (delimiter < 0 || lines.slice(delimiter + 1).some((line) => signatureDelimiter.test(line)) || rendered.issue !== textual.issue ||
        (authored !== paragraphs(rendered.text) && (!signoff || signoff.includes("\n") || authored !== paragraphs(rendered.text) + "\n\n" + signoff))) {
      return { text: "", issue: "divergent_alternatives" };
    }
    return rendered;
  }
  if (type !== "text/plain" && type !== "text/html") return { text: "", issue: "unverifiable_body" };
  const data = part.body?.data;
  if (!data) return { text: "", issue: "body_unavailable" };
  if (data.length > maxPartBytes) return { text: "", issue: "message_limit" };
  const contentType = unique(part, "Content-Type");
  const charset = /\bcharset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? "")?.[1];
  try {
    let text: string;
    if (pilot) {
      const declaration = contentType && /^(text\/(?:plain|html))(?:[ \t]*;[ \t]*charset=(?:"(utf-8|us-ascii)"|(utf-8|us-ascii)))?$/i.exec(contentType);
      const disposition = unique(part, "Content-Disposition");
      if (contentType === undefined || (contentType && (!declaration || declaration[1]?.toLowerCase() !== type)) ||
          disposition === undefined || (disposition && !/^inline$/i.test(disposition)) || part.parts?.length ||
          !/^[a-z0-9_-]+={0,2}$/i.test(data)) return { text: "", issue: "unverifiable_body" };
      const bytes = Uint8Array.from(atob(data.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
      if ((part.body?.size !== undefined && part.body.size !== bytes.length) ||
          (charset?.toLowerCase() === "us-ascii" && bytes.some((byte) => byte > 127))) return { text: "", issue: "unverifiable_body" };
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } else {
      text = decodeBody(data, charset);
    }
    return type === "text/html" ? authoredHtml(text, !pilot) : authoredText(text);
  } catch {
    return { text: "", issue: "body_unavailable" };
  }
};

const recipients = (message: Message, self: ReadonlySet<string>, primary: string, forwards = false) => {
  const from = mailboxes(unique(message.payload, "From"));
  const to = mailboxes(unique(message.payload, "To"));
  const cc = mailboxes(unique(message.payload, "Cc"));
  if (from?.length !== 1 || !to || !cc) return;
  const sender = from[0]!;
  const sent = message.labelIds?.includes("SENT") && self.has(sender);
  const addressed = [...new Set([...to, ...cc].filter((address) => self.has(address)))];
  const delivered = mailboxes(unique(message.payload, "Delivered-To"));
  const visible = new Set([...from, ...to, ...cc]);
  const caseAmbiguous = [...visible, ...(delivered ?? [])].some((address) =>
    !self.has(address) && [...self].some((identity) => identity.toLowerCase() === address.toLowerCase()));
  const identity = sent ? sender : addressed.length === 1 && delivered &&
    (delivered.length === 1 && delivered[0] === addressed[0] || delivered.length === 0 && addressed[0] === primary)
    ? addressed[0] : undefined;
  const replyTo = mailboxes(unique(message.payload, "Reply-To"));
  const mtaSender = mailboxes(unique(message.payload, "Sender"));
  const precedence = unique(message.payload, "Precedence");
  const unclearVisibility = caseAmbiguous || precedence === undefined || /\b(?:list|bulk|junk)\b/i.test(precedence) ||
    has(message.payload, /^(?:bcc|resent-.*|list-.*|mail-(?:followup|reply)-to|x-forwarded-(?:for|to)|x-beenthere|x-mailing-list)$/i) ||
    message.labelIds?.some((label) => ["DRAFT", "SPAM", "TRASH"].includes(label)) ||
    (!forwards && forward.test(subjectText(unique(message.payload, "Subject") ?? "Fwd:")));
  const unsafe = unclearVisibility || !identity || (!sent && self.has(sender)) || !replyTo ||
    (replyTo.length > 0 && (replyTo.length !== 1 || replyTo[0] !== sender)) ||
    !mtaSender || (mtaSender.length > 0 && (mtaSender.length !== 1 || mtaSender[0] !== sender));
  return { sender, to, cc, sent, identity, unsafe, unclearVisibility, visible };
};

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const subjectText = (value: string) => value
  .replace(/\r\n(?=[ \t])/g, "").replace(/\t/g, " ")
  .replace(/\?= +(?==\?)/g, "?=")
  .replace(/=\?([^?\s]+)\?([bq])\?([!-~]+?)\?=/gi, (word: string, charset: string, encoding: string, text: string) => {
    try {
      return decodeBody(encoding.toLowerCase() === "b" ? text : btoa(text.replaceAll("_", " ")
        .replace(/=([a-f0-9]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)))), charset);
    } catch {
      return word;
    }
  });

export const prepareReply = async (ctx: Base, target: Target, base: string, input: ComposeInput, read: typeof google, ordinary = false) => {
  const anchor = input.replyToMessageId?.trim();
  if (!anchor || !gmailId.test(anchor)) throw new Error("Pass a Gmail message ID to reply to.");
  const [parent, settings]: [Message, { sendAs?: {
    sendAsEmail: string; isPrimary?: boolean; verificationStatus?: string;
  }[] }] = await Promise.all([
    read(ctx, target, base + "/messages/" + encodeURIComponent(anchor), {
      search: { format: "metadata", fields: replyEnvelopeFields },
    }),
    read(ctx, target, base + "/settings/sendAs", {
      search: { fields: "sendAs(sendAsEmail,isPrimary,verificationStatus)" },
    }),
  ]);
  const inReplyTo = ownId(parent);
  if (parent.id !== anchor || !gmailId.test(parent.threadId ?? "") || !inReplyTo || parent.labelIds?.includes("DRAFT")) {
    throw new Error("The selected message cannot be used for a native Gmail reply.");
  }
  const primary = mailbox(target.email);
  if (!primary || !Array.isArray(settings.sendAs)) throw new Error("Could not verify this Gmail account's send-as identities.");
  const aliases = settings.sendAs.flatMap((alias) => {
    const address = mailbox(alias.sendAsEmail ?? "");
    return address && (alias.isPrimary && address === primary || alias.verificationStatus === "accepted") ? [address] : [];
  });
  const self = new Set([primary, ...aliases]);
  if (new Set([...self].map((address) => address.toLowerCase())).size !== self.size) {
    throw new Error("Verified Gmail send-as identities are ambiguous. Do not infer a reply envelope.");
  }
  const original = recipients(parent, self, primary);
  const dated = (message: Message) => typeof message.internalDate === "string" && !/[^0-9]/.test(message.internalDate) && validDate(message);
  const onePeer = (message: Message, envelope: ReturnType<typeof recipients>) => {
    const delivered = mailboxes(unique(message.payload, "Delivered-To"));
    if (!envelope || envelope.unsafe || envelope.identity !== primary || envelope.to.length !== 1 ||
        envelope.visible.size !== 2 || !envelope.visible.has(primary) ||
        (message.labelIds?.includes("SENT") ?? false) !== (envelope.sender === primary) || !dated(message) ||
        has(message.payload, /^(?:cc|x-forwarded-.*|x-original-(?:from|to)|x-envelope-to)$/i) ||
        delivered === undefined || (delivered.length !== 0 && (delivered.length !== 1 || delivered[0] !== primary))) return;
    return envelope.sender === primary ? envelope.to[0] : envelope.sender;
  };
  const peer = ordinary ? onePeer(parent, original) : undefined;
  const override = input.to !== undefined || input.cc !== undefined || input.bcc !== undefined || input.from !== undefined;
  if (ordinary && (!peer || override || input.replyAll || input.html || input.quoteHistory === false || input.subject !== undefined)) {
    throw new Error("An ordinary Gmail reply requires the verified primary mailbox and exactly one visible peer, with no overrides.");
  }
  const storedSubject = unique(parent.payload, "Subject");
  const originalSubject = storedSubject === undefined || storedSubject.length > 8192 ? undefined : subjectText(storedSubject);
  if (ordinary && originalSubject?.includes("=?")) throw new Error("The selected Gmail subject contains ambiguous encoded-word text.");
  const normalizedSubject = (value: string) => value.replace(/^(?:re:\s*)+/i, "").trim();
  if (originalSubject === undefined || /[\x00-\x1f\x7f]/.test(originalSubject) ||
      (ordinary && (!normalizedSubject(originalSubject) || originalSubject !== originalSubject.trim() ||
        originalSubject.length > 255 || unsafeReplyText.test(originalSubject))) ||
      (input.subject !== undefined && normalizedSubject(input.subject) !== normalizedSubject(originalSubject))) {
    throw new Error("A native Gmail reply must keep the selected message's subject.");
  }
  const subject = /^re:/i.test(originalSubject) ? originalSubject : "Re: " + originalSubject;
  const to = new Set(explicitMailboxes("to", input.to));
  const cc = new Set(explicitMailboxes("cc", input.cc));
  const bcc = new Set(explicitMailboxes("bcc", input.bcc));
  const from = override ? mailbox(input.from?.trim() ?? "") : original?.identity;
  if (!override) {
    const destination = original?.sent ? original.to.filter((address) => !self.has(address)) : [original?.sender];
    if (!original || original.unsafe || destination.length !== 1 || !destination[0] || self.has(destination[0])) {
      throw new Error("Cannot infer a safe reply envelope. An explicit From must match the parent mailbox identity and recipients must already be visible; otherwise review an unthreaded new message.");
    }
    to.add(destination[0]);
    if (input.replyAll) {
      for (const address of [...original.to, ...original.cc]) if (!self.has(address) && !to.has(address)) cc.add(address);
    }
  }
  if (!from || !self.has(from)) throw new Error("Pass a verified send-as From for the explicit reply envelope.");
  if (!to.size) throw new Error("Pass at least one explicit To recipient for the reply envelope.");
  if (override && (!original || original.unclearVisibility || original.identity !== from || bcc.size || !original.visible.has(from) ||
      [...to, ...cc].some((address) => !original.visible.has(address)))) {
    throw new Error("Threaded reply requires a matching parent mailbox identity and verified audience. Review a separate unthreaded new message.");
  }
  for (const address of to) cc.delete(address);
  for (const address of [...to, ...cc]) bcc.delete(address);
  const audience = [...to, ...cc, ...bcc];
  const visibleSender = (message: Message) => {
    const visible = recipients(message, self, primary);
    const visibleSubject = ordinary ? subjectText(unique(message.payload, "Subject") ?? "") : "";
    return visible && !visible.unsafe && visible.identity === from && audience.every((address) => visible.visible.has(address)) &&
      (!ordinary || (onePeer(message, visible) === peer && !visibleSubject.includes("=?") && !unsafeReplyText.test(visibleSubject) &&
        normalizedSubject(visibleSubject) === normalizedSubject(originalSubject)))
      ? visible.sender : undefined;
  };
  const issues = new Set<HistoryIssue>();
  let trail = [parent];
  const hasAncestry = (message: Message) => has(message.payload, /^(?:in-reply-to|references)$/i);
  const ancestry = ordinary ? pilotAncestryId : ancestryId;
  const follows = !override && visibleSender(parent) && ancestry(parent);
  if (ordinary || follows) {
    const thread: { id?: string; messages?: Message[] } = await read(ctx, target, base + "/threads/" + encodeURIComponent(parent.threadId), {
      search: { format: "metadata", fields: "id,messages(" + replyEnvelopeFields + ")" },
    });
    if (thread.id !== parent.threadId) throw new Error("Gmail returned an unexpected reply thread.");
    const messages = thread.messages ?? [];
    if (ordinary) {
      if (!Array.isArray(thread.messages) || messages.length > pilotThreadLimit ||
          new Set(messages.map((message) => message.id)).size !== messages.length ||
          messages.some((message) => !gmailId.test(message.id ?? "") || message.threadId !== parent.threadId || !dated(message))) {
        throw new Error("Could not verify the selected Gmail thread's freshness.");
      }
      const snapshot = messages.find((message) => message.id === parent.id);
      if (!snapshot || !sameEnvelope(parent, snapshot) || messages.filter((message) => ownId(message) === inReplyTo).length !== 1) {
        throw new Error("Gmail reply history changed; preview the reply again.");
      }
      if (messages.some((message) => message.id !== parent.id && timestamp(message) >= timestamp(parent))) {
        throw new Error("The selected Gmail message is no longer the verified latest message. Select an anchor again.");
      }
    }
    if (follows) {
      const byId = new Map<string, Message | null>();
      for (const message of messages) {
        const id = ownId(message);
        if (id && gmailId.test(message.id ?? "") && message.threadId === parent.threadId) byId.set(id, byId.has(id) ? null : message);
      }
      const threadParent = byId.get(inReplyTo);
      if (threadParent?.id === parent.id) {
        const seen = new Set([inReplyTo]);
        for (;;) {
          const child = trail.at(-1)!;
          const id = ancestry(child);
          const next = id && byId.get(id);
          if (!hasAncestry(child)) break;
          if (trail.length >= (ordinary ? pilotTrailLimit : maxMessages)) { issues.add("message_limit"); break; }
          if (!id || !next || seen.has(id) || !validDate(child) || !validDate(next) ||
              (ordinary ? timestamp(next) >= timestamp(child) : timestamp(next) > timestamp(child))) { issues.add("ancestry_unavailable"); break; }
          if (!visibleSender(next)) { issues.add("unsafe_ancestry"); break; }
          seen.add(id);
          trail.push(next);
        }
      } else {
        trail = [];
        issues.add("ancestry_unavailable");
      }
    } else if (hasAncestry(parent)) issues.add("ancestry_unavailable");
  } else if (override) {
    issues.add("explicit_envelope");
  } else if (!visibleSender(parent)) {
    issues.add("unsafe_ancestry");
  } else if (hasAncestry(parent)) {
    issues.add("ancestry_unavailable");
  }
  const references = [...trail.slice(1).reverse().map((message) => ownId(message)!), inReplyTo];
  const quoted = !override && input.quoteHistory !== false && visibleSender(parent)
    ? await mapLimit(trail, 4, async (metadata) => {
        const message: Message | undefined = await read(ctx, target, base + "/messages/" + encodeURIComponent(metadata.id), {
          search: { format: "full", fields: "id,threadId,labelIds,internalDate,payload" },
        }).catch((error) => {
          if (!ordinary || !(error instanceof ReplyReadLimit)) throw error;
          return undefined;
        });
        if (!message && ordinary) return { attribution: "", text: "", issue: "message_limit" as const };
        if (!message) throw new Error("Gmail reply history changed; preview the reply again.");
        const sender = visibleSender(message);
        if (message.id !== metadata.id || message.threadId !== parent.threadId ||
            ownId(message) !== ownId(metadata) || ancestry(message) !== ancestry(metadata) ||
            message.internalDate !== metadata.internalDate || !sender || sender !== visibleSender(metadata) ||
            (ordinary && !sameEnvelope(metadata, message))) {
          throw new Error("Gmail reply history changed; preview the reply again.");
        }
        const date = validDate(message) ? new Date(timestamp(message)).toISOString().slice(0, 16).replace("T", " ") + " UTC" : undefined;
        const attribution = (date ? "On " + date + ", " : "") + sender + " wrote:";
        return { attribution, ...authoredBody(message.payload, 0, ordinary) };
      })
    : [];
  let body = input.body;
  let remaining = ordinary ? pilotQuoteLimit : maxQuoteChars;
  const segments: { attribution: string; text: string }[] = [];
  for (const quote of quoted) {
    if (quote.issue) issues.add(quote.issue);
    if ("signature" in quote && quote.signature) issues.add("signature_omitted");
    if (!quote.text) continue;
    if (remaining <= 0) { issues.add("quote_shortened"); continue; }
    const chars = Array.from(quote.text);
    const cap = Math.min(remaining, ordinary ? 1_000 : maxMessageChars);
    const text = chars.length > cap ? chars.slice(0, cap).join("") + "\n[Quote shortened]" : quote.text;
    if (chars.length > cap) issues.add("quote_shortened");
    remaining -= Math.min(chars.length, cap);
    segments.push({ attribution: quote.attribution, text });
    body += input.html
      ? '<div class="gmail_quote"><div class="gmail_attr">' + escapeHtml(quote.attribution) +
        '</div><blockquote>' + escapeHtml(text).replaceAll("\n", "<br>") + "</blockquote></div>"
      : "\n\n" + quote.attribution + "\n" + text.split("\n").map((line) => "> " + line).join("\n");
  }
  const historyStatus = override ? "omitted" : input.quoteHistory === false ? "disabled"
    : !segments.length ? "omitted" : issues.size ? "partial" : "included";
  return {
    replyToMessageId: anchor, from, to: [...to], cc: [...cc], bcc: [...bcc], subject, body, newBody: input.body,
    html: input.html ?? false, threadId: parent.threadId, inReplyTo, references,
    history: { status: historyStatus, issues: [...issues], untrustedSegments: segments },
  };
};

export type QuotedHistory = {
  readonly text: string;
  readonly history: { readonly status: "included" | "partial" | "omitted"; readonly issues: HistoryIssue[] };
};

type Segment = { attribution: string; text: string };
const maxEmbedded = 12;
const invisibleArtifacts = /[\uFEFF\u200B\u2060\u00AD]/g;
const allowedJoiners = /[\u200D\uFE00-\uFE0F\u{E0100}-\u{E01EF}\t]/gu;
const cleanSegment = (text: string) => {
  const clean = text.replace(/\r\n?/g, "\n").replaceAll("\u00a0", " ").replace(invisibleArtifacts, "");
  return unsafeReplyText.test(clean.replace(/\n/g, "").replace(allowedJoiners, "")) ? undefined : clean;
};

const hiddenHtml = new Set(["head", "style", "script", "template", "noscript", "title", "meta", "link", "base", "object",
  "iframe", "embed", "svg", "math", "audio", "video", "canvas", "map", "input", "button", "select", "textarea"]);
const blockTags = new Set(["address", "article", "aside", "center", "dd", "details", "dir", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "menu", "nav",
  "ol", "p", "pre", "section", "summary", "table", "tbody", "thead", "tfoot", "tr", "ul"]);
const zero = String.raw`(?:0+(?:\.0*)?|\.0+)`;
const hiddenStyle = new RegExp(String.raw`(?:^|;)\s*(?:display\s*:\s*none|mso-hide\s*:\s*all|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*${zero}\s*(?:;|$|!)|` +
  String.raw`font-size\s*:\s*${zero}[a-z%]*\s*(?:;|$|!)|(?:max-)?(?:height|width)\s*:\s*${zero}[a-z%]*\s*(?:;|$|!))`, "i");
const hidingRule = new RegExp(String.raw`(?:display\s*:\s*none|mso-hide\s*:\s*all|visibility\s*:\s*(?:hidden|collapse)|` +
  String.raw`opacity\s*:\s*${zero}\s*(?:[;}!]|$)|font-size\s*:\s*${zero}[a-z%]*\s*(?:[;}!]|$)|` +
  String.raw`(?:^|[^-\w])(?:max-)?(?:height|width)\s*:\s*${zero}[a-z%]*\s*(?:[;}!]|$))`, "i");

/**
 * Renders an HTML body as the text a reader saw: hidden elements are dropped and blockquotes become "> " quoting.
 * Returns undefined when a stylesheet hides content, since which elements it hides is not resolved here.
 */
const htmlText = (html: string) => {
  const lines: { depth: number; text: string }[] = [];
  let line = "";
  let depth = 0;
  let pre = 0;
  let deep = false;
  const flush = (force = false) => {
    if (line.trim() || force) lines.push({ depth, text: line.replace(/[ \t]+$/, "") });
    line = "";
  };
  const walk = (node: DefaultTreeAdapterTypes.Node, level: number): void => {
    if (level > 256) { deep = true; return; }
    if ("value" in node && node.nodeName === "#text") {
      const value = pre ? node.value : node.value.replace(/[ \t\n\f\r]+/g, " ");
      if (pre) {
        const [first, ...rest] = value.split("\n");
        line += first;
        for (const next of rest) { flush(true); line = next!; }
      } else line += line ? value : value.replace(/^ /, "");
      return;
    }
    if (!("tagName" in node)) {
      if ("childNodes" in node) for (const child of node.childNodes) walk(child, level + 1);
      return;
    }
    const attrs = new Map(node.attrs.map(({ name, value }) => [name.toLowerCase(), value]));
    if (hiddenHtml.has(node.tagName) || attrs.has("hidden") || hiddenStyle.test(attrs.get("style") ?? "")) return;
    if (node.tagName === "br") { flush(true); return; }
    if (node.tagName === "img") {
      const alt = (attrs.get("alt") ?? "").trim();
      if (alt) line += "[image: " + alt + "]";
      return;
    }
    const quote = node.tagName === "blockquote";
    const block = quote || blockTags.has(node.tagName);
    if (block) flush();
    if (quote) depth++;
    if (node.tagName === "pre") pre++;
    if (node.tagName === "li") line += "- ";
    for (const child of node.childNodes) walk(child, level + 1);
    if (node.tagName === "pre") pre--;
    if (block) flush();
    if (node.tagName === "p") lines.push({ depth, text: "" });
    if (quote) depth--;
  };
  const hiding = (node: DefaultTreeAdapterTypes.Node, level: number): boolean => level > 256 || ("tagName" in node &&
    node.tagName === "style" && node.childNodes.some((child) => "value" in child && hidingRule.test(child.value))) ||
    ("childNodes" in node && node.childNodes.some((child) => hiding(child, level + 1)));
  const doc = parse(html);
  if (hiding(doc, 0)) return;
  walk(doc, 0);
  if (deep) return;
  flush();
  const out: string[] = [];
  for (const { depth: level, text } of lines) {
    const rendered = level ? ">".repeat(level) + (text ? " " + text : "") : text;
    if (!text && out.length && out.at(-1)!.replace(/^>+/, "") === "" && out.at(-1)!.length === rendered.length) continue;
    out.push(rendered);
  }
  return out.join("\n");
};

/**
 * The text every recipient received in a message: the text/plain alternative when there is one, else the rendered
 * HTML. Attachments and inline images are not part of it.
 */
const messageText = (part: Part | undefined, depth = 0): { text: string } | { issue: HistoryIssue } => {
  if (!part || depth > 16) return { issue: "body_unavailable" };
  const type = part.mimeType?.toLowerCase() ?? "";
  if (type.startsWith("multipart/")) {
    const parts = (part.parts ?? []).filter((item) => !item.filename && !item.body?.attachmentId &&
      !/^\s*attachment/i.test(unique(item, "Content-Disposition") ?? "") &&
      /^(?:text\/(?:plain|html)|multipart\/)/i.test(item.mimeType ?? ""));
    if (type === "multipart/alternative") {
      const ordered = [...parts.filter((item) => item.mimeType?.toLowerCase() === "text/plain"),
        ...parts.filter((item) => item.mimeType?.toLowerCase().startsWith("multipart/")),
        ...parts.filter((item) => item.mimeType?.toLowerCase() === "text/html")];
      let last: { issue: HistoryIssue } = { issue: "body_unavailable" };
      for (const item of ordered) {
        const result = messageText(item, depth + 1);
        if ("text" in result) return result;
        last = result;
      }
      return last;
    }
    if (type === "multipart/related") return messageText(part.parts?.[0], depth + 1);
    const results = parts.map((item) => messageText(item, depth + 1));
    const failed = results.find((result) => "issue" in result);
    if (failed || !results.length) return failed ?? { issue: "body_unavailable" };
    return { text: results.map((result) => "text" in result ? result.text.replace(/\s+$/, "") : "").join("\n\n") };
  }
  if (type !== "text/plain" && type !== "text/html") return { issue: "body_unavailable" };
  const data = part.body?.data;
  if (!data) return { issue: "body_unavailable" };
  if (data.length > maxPartBytes) return { issue: "message_limit" };
  const charset = /\bcharset\s*=\s*"?([^";\s]+)"?/i.exec(unique(part, "Content-Type") ?? "")?.[1];
  try {
    const text = decodeBody(data, charset);
    const rendered = type === "text/html" ? htmlText(text) : text;
    return rendered === undefined ? { issue: "unverifiable_body" } : { text: rendered };
  } catch {
    return { issue: "body_unavailable" };
  }
};

const quoted = /^\s*>/;
const forwardMarker = /^\s*(?:-{2,}\s*(?:forwarded message|original message)\s*-*|begin forwarded message:?)\s*$/i;
const headerField = /^\s*(?:from|sent|date|to|cc|subject|reply-to)\s*:/i;
const outlookHeader = (lines: readonly string[], i: number) => /^\s*from\s*:\s*\S/i.test(lines[i] ?? "") &&
  lines.slice(i + 1, i + 6).some((next) => /^\s*(?:sent|date)\s*:\s*\S/i.test(next)) &&
  lines.slice(i + 1, i + 6).some((next) => /^\s*(?:to|subject)\s*:\s*\S/i.test(next));
const wrote = /\bwrote\s*:\s*$/i;
const writes = String.raw`(?:wrote|escribió|a écrit|schrieb|ha scritto|schreef|escreveu|napisał\(a\)|napisał|skrev|kirjoitti)\s*:\s*$`;
const fullAttribution = new RegExp(String.raw`^\s*(?:on|le|el|am|op|il|em|den)\s.*\b` + writes, "iu");
const writerOnly = new RegExp(String.raw`\b` + writes, "iu");
/** The first line of the attribution that ends at `colon`, or -1 when that line is not an attribution. */
const attributionAt = (lines: readonly string[], colon: number) => {
  let first = colon;
  const continued = /^\s*(?:<|[^\s<>@]+@[^\s<>]+>)/.test(lines[colon] ?? "");
  while (first > 0 && first > colon - 4 && lines[first - 1]!.trim() &&
    ((first === colon && continued) || /(?:[<,]|\b(?:am|pm|\d{1,2}:\d{2}))\s*$/i.test(lines[first - 1]!))) first--;
  if (first < colon && fullAttribution.test(joined(lines.slice(first, colon + 1)))) return first;
  return fullAttribution.test(lines[colon] ?? "") || writerOnly.test(lines[colon] ?? "") ? colon : -1;
};
const joined = (lines: readonly string[]) => lines.map((entry) => entry.trim()).filter(Boolean).join(" ")
  .replace(/<\s+/g, "<").replace(/\s+>/g, ">");

/**
 * Splits a message's text into what its sender wrote and the history it carried. Quoted history is returned only
 * when `expand` is set (the oldest message of the trail, whose parent is not in the thread); forwarded content is
 * always returned, because no earlier message in the thread holds it.
 */
const historySegments = (text: string, attribution: string, expand: boolean, depth: number,
  issues: Set<HistoryIssue>): Segment[] => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const whole = (): Segment[] => (lines.join("\n").trim() ? [{ attribution, text: lines.join("\n").trim() }] : []);
  const start = lines.findIndex((entry, i) => quoted.test(entry) || forwardMarker.test(entry) || outlookHeader(lines, i));
  if (start < 0) return whole();
  if (depth >= maxEmbedded) { issues.add("message_limit"); return whole(); }
  if (quoted.test(lines[start]!)) {
    let end = start;
    while (end > 0 && !lines[end - 1]!.trim()) end--;
    const opening = end > 0 ? attributionAt(lines, end - 1) : -1;
    if (opening >= 0) end = opening;
    const blocks: { attribution: string; lines: string[] }[] = [];
    for (let i = end; i < lines.length;) {
      if (!lines[i]!.trim()) { i++; continue; }
      const head = i;
      while (i < lines.length && lines[i]!.trim() && !quoted.test(lines[i]!)) i++;
      if (i - head > 4 || (i > head && attributionAt(lines, i - 1) !== head) || (blocks.length && i === head)) return whole();
      const attributed = i;
      while (i > head && i < lines.length && !lines[i]!.trim()) i++;
      const body = i;
      while (i < lines.length && quoted.test(lines[i]!)) i++;
      if (i === body) return whole();
      blocks.push({ attribution: joined(lines.slice(head, attributed)), lines: lines.slice(body, i).map((entry) => entry.replace(/^\s*>[ ]?/, "")) });
    }
    const authored = lines.slice(0, end).join("\n").trim();
    const own = authored ? [{ attribution, text: authored }] : [];
    if (!expand) return own;
    return [...own, ...blocks.flatMap((block) => {
      let inner = block.lines;
      let innerAttribution = block.attribution;
      if (!innerAttribution) {
        const first = inner.findIndex((entry) => entry.trim());
        let close = first;
        while (close >= 0 && close < inner.length && inner[close]!.trim() && !wrote.test(inner[close]!)) close++;
        if (first >= 0 && close < inner.length && close - first < 4 && wrote.test(inner[close] ?? "")) {
          innerAttribution = joined(inner.slice(first, close + 1));
          inner = inner.slice(close + 1);
        }
      }
      return historySegments(inner.join("\n"), innerAttribution || "Earlier message:", true, depth + 1, issues);
    })];
  }
  const authored = lines.slice(0, start).join("\n").trim();
  if (!expand && !/forward/i.test(lines[start]!)) return authored ? [{ attribution, text: authored }] : [];
  let close = forwardMarker.test(lines[start]!) ? start + 1 : start;
  while (close < lines.length && !lines[close]!.trim()) close++;
  const headerStart = close;
  while (close < lines.length && close - headerStart < 16 && (headerField.test(lines[close]!) ||
    (close > headerStart && (/^[ \t]+\S/.test(lines[close]!) || /[,<]\s*$/.test(lines[close - 1]!))))) close++;
  const header = lines.slice(start, close).map((entry) => entry.trim()).filter(Boolean).join("\n");
  return [
    ...(authored ? [{ attribution, text: authored }] : []),
    ...historySegments(lines.slice(close).join("\n"), header, true, depth + 1, issues),
  ];
};

/**
 * Quotes the reply's ancestry, newest first, for a reply whose envelope is already chosen. A message is quoted only
 * when every recipient of the reply was already visible on it, and the trail stops at the first message that fails
 * that check. Each message contributes the text it carried that no newer quoted message already holds: what its
 * sender wrote, and any forwarded content. When the trail reaches a message whose parent is not in this Gmail thread,
 * the history that message itself carried is quoted too, since every recipient already received it there.
 */
export const quoteHistory = async (ctx: Base, target: Target, base: string, threadId: string, anchor: string,
  audience: readonly string[], html: boolean, read: typeof google): Promise<QuotedHistory> => {
  const issues = new Set<HistoryIssue>();
  const omitted = (issue: HistoryIssue): QuotedHistory => ({ text: "", history: { status: "omitted", issues: [issue] } });
  const readers = audience.map((entry) => mailbox(entry.trim()));
  if (readers.some((address) => !address)) return omitted("explicit_envelope");
  const primary = mailbox(target.email);
  if (!primary) return omitted("unsafe_ancestry");
  const self = new Set([primary]);
  const visibleSender = (message: Message) => {
    const visible = recipients(message, self, primary, true);
    if (!visible || visible.unclearVisibility) return;
    return readers.every((address) => visible.visible.has(address!)) ? visible.sender : undefined;
  };
  const thread: { id?: string; messages?: Message[] } = await read(ctx, target, base + "/threads/" + encodeURIComponent(threadId), {
    search: { format: "metadata", fields: "id,messages(" + replyEnvelopeFields + ")" },
  });
  const messages = thread.id === threadId && Array.isArray(thread.messages) ? thread.messages : [];
  const parent = messages.find((message) => message.id === anchor && message.threadId === threadId);
  if (!parent) return omitted("ancestry_unavailable");
  if (!visibleSender(parent)) return omitted("unsafe_ancestry");
  const byId = new Map<string, Message | null>();
  for (const message of messages) {
    const id = ownId(message);
    if (id && gmailId.test(message.id ?? "") && message.threadId === threadId) byId.set(id, byId.has(id) ? null : message);
  }
  const trail = [parent];
  const seen = new Set([parent.id]);
  let reachedStart = false;
  for (;;) {
    const child = trail.at(-1)!;
    const id = ancestryId(child);
    if (!id) {
      if (has(child.payload, /^(?:in-reply-to|references)$/i)) issues.add("ancestry_unavailable");
      else reachedStart = true;
      break;
    }
    const next = byId.get(id);
    if (next === undefined) { reachedStart = true; break; }
    if (!next || seen.has(next.id) || !validDate(next) || !validDate(child) || timestamp(next) > timestamp(child)) {
      issues.add("ancestry_unavailable");
      break;
    }
    if (!visibleSender(next)) { issues.add("unsafe_ancestry"); break; }
    if (trail.length >= maxMessages) { issues.add("message_limit"); break; }
    seen.add(next.id);
    trail.push(next);
  }
  const bodies = await mapLimit(trail, 4, async (metadata) => {
    const message: Message = await read(ctx, target, base + "/messages/" + encodeURIComponent(metadata.id), {
      search: { format: "full", fields: "id,threadId,labelIds,internalDate,payload" },
    });
    const sender = visibleSender(message);
    if (message.id !== metadata.id || message.threadId !== threadId || ownId(message) !== ownId(metadata) ||
        message.internalDate !== metadata.internalDate || !sender || sender !== visibleSender(metadata)) {
      return { segments: [] as Segment[], issue: "unsafe_ancestry" as const };
    }
    const date = validDate(message) ? new Date(timestamp(message)).toISOString().slice(0, 16).replace("T", " ") + " UTC" : undefined;
    const attribution = (date ? "On " + date + ", " : "") + sender + " wrote:";
    const body = messageText(message.payload);
    if ("issue" in body) return { segments: [] as Segment[], issue: body.issue };
    return { segments: historySegments(body.text, attribution, reachedStart && metadata === trail.at(-1), 0, issues) };
  });
  let text = "";
  let remaining = maxQuoteChars;
  let count = 0;
  for (const entry of bodies) {
    if ("issue" in entry && entry.issue) issues.add(entry.issue);
    for (const segment of entry.segments) {
      const clean = cleanSegment(segment.text);
      const attribution = cleanSegment(segment.attribution);
      if (clean === undefined || attribution === undefined) { issues.add("unverifiable_body"); continue; }
      if (!clean.trim()) continue;
      if (remaining <= 0) { issues.add("quote_shortened"); continue; }
      const cap = Math.min(remaining, maxMessageChars);
      const heading = Array.from(attribution);
      if (heading.length >= cap) {
        issues.add("quote_shortened");
        continue;
      }
      const chars = Array.from(clean);
      const room = cap - heading.length;
      const body = chars.length > room ? chars.slice(0, room).join("") + "\n[Quote shortened]" : clean;
      if (chars.length > room) issues.add("quote_shortened");
      remaining -= heading.length + Math.min(chars.length, room);
      count++;
      text += html
        ? '<div class="gmail_quote"><div class="gmail_attr">' + escapeHtml(attribution).replaceAll("\n", "<br>") +
          '</div><blockquote>' + escapeHtml(body).replaceAll("\n", "<br>") + "</blockquote></div>"
        : "\n\n" + attribution + "\n" + body.split("\n").map((line) => line.startsWith(">") ? ">" + line : "> " + line).join("\n");
    }
  }
  return { text, history: { status: !count ? "omitted" : issues.size ? "partial" : "included", issues: [...issues] } };
};
