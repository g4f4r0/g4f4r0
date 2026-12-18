import { json, query, type RouterChild } from "apps";
import { canaryOwners } from "./canary-pins.js";
import { composeReply, replyBase, reviewMessage } from "./canary.js";
import { ReplyReadLimit, unsafeReplyText } from "./reply.js";
import { google, type Base, type Context, type Source, type WriteContext } from "./shared.js";

const mailbox = "johan@hellogafaro.com";
const gmail = new URL(replyBase);
const id = (value: string) => value.length > 0 && value.length <= 128 && !/[^a-z0-9_-]/i.test(value);
const kib = 1024;
const unexpectedRead = () => new Error("Unexpected ordinary Gmail reply read.");

const boundedContext = (ctx: Context, anchor: string): Base => {
  let profile = false, metadata = false, thread = false;
  const full = new Set<string>();
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]);
  return { signal, cache: ctx.cache, fetch: async (address, init) => {
    if (typeof address !== "string" || (init?.method ?? "GET") !== "GET" || init?.body != null) throw unexpectedRead();
    const url = new URL(address);
    const [collection, item] = url.pathname.slice(gmail.pathname.length + 1).split("/");
    const format = url.searchParams.get("format");
    let limit: number;
    if (!profile && address === replyBase + "/profile") {
      profile = true;
      limit = 8 * kib;
    } else if (!profile || url.origin !== gmail.origin || !item || !id(item) ||
        url.pathname !== gmail.pathname + "/" + collection + "/" + item) {
      throw unexpectedRead();
    } else if (!metadata && collection === "messages" && item === anchor && format === "metadata") {
      metadata = true;
      limit = 24 * kib;
    } else if (metadata && !thread && collection === "threads" && format === "metadata") {
      thread = true;
      limit = 96 * kib;
    } else if (thread && collection === "messages" && format === "full" && full.size < 4 && !full.has(item)) {
      full.add(item);
      limit = 64 * kib;
    } else {
      throw unexpectedRead();
    }
    const res = await ctx.fetch(address, { ...init, redirect: "manual", signal });
    if (res.status >= 300 && res.status < 400) throw new Error("Gmail returned a redirect; the reply was not prepared.");
    if (Number(res.headers.get("content-length")) > limit) {
      void res.body?.cancel().catch(() => {});
      throw new ReplyReadLimit("Gmail reply source exceeded the read limit.");
    }
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      throw new Error("Gmail could not verify the selected reply.");
    }
    const reader = res.body.getReader();
    const data = new Uint8Array(limit);
    let size = 0;
    try {
      for (;;) {
        const bytes = await reader.read();
        if (bytes.done) break;
        if (size + bytes.value.length > limit) {
          void reader.cancel().catch(() => {});
          throw new ReplyReadLimit("Gmail reply source exceeded the read limit.");
        }
        data.set(bytes.value, size);
        size += bytes.value.length;
      }
    } finally {
      reader.releaseLock();
    }
    return new Response(data.subarray(0, size), { headers: { "content-type": "application/json" } });
  } };
};

export const ordinaryReplyTools = (source: Source): Record<string, RouterChild<Context, WriteContext>> => {
  const matches = source.accounts.filter(({ id }) => id === canaryOwners[mailbox]);
  if (matches.length !== 1) return {};
  const selected = matches[0]!;
  return { prepareReply: query({
    description: "Prepare a one-to-one Reply from the verified business Gmail mailbox, without sending or saving. Pass only account (mailbox address), replyToMessageId (explicit Gmail anchor), and body (new plain text). Does not support Reply All or overrides. Review the complete exactReview and omissions; separate user approval is required before the unchanged wire can be sent.",
    input: json(),
  }, async (ctx: Context, input: unknown) => {
    const keys = ["account", "replyToMessageId", "body"] as const;
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== keys.length || !keys.every((key) => Object.hasOwn(input, key))) {
      throw new Error("Pass only the selected mailbox, exact Gmail message ID and new plain text.");
    }
    const { account, replyToMessageId, body } = input as Record<string, unknown>;
    if (account !== mailbox || typeof replyToMessageId !== "string" || !id(replyToMessageId) ||
        typeof body !== "string" || !body.trim() || body.length > 1600 || unsafeReplyText.test(body.replace(/\r\n|[\t\n]/g, ""))) {
      throw new Error("Pass the verified business mailbox, exact Gmail message ID and up to 1,600 characters of new plain text.");
    }
    const bounded = boundedContext(ctx, replyToMessageId);
    const email = await source.address(bounded, selected);
    if (email !== account) throw new Error("The selected Gmail account no longer matches its verified mailbox.");
    const target = { account: selected, email };
    const message = await composeReply(bounded, target, { body, replyToMessageId }, "send",
      (readCtx, readTarget, url, options) => {
        if (readTarget !== target || (options?.method ?? "GET") !== "GET" || options?.body !== undefined) throw unexpectedRead();
        return url === replyBase + "/settings/sendAs"
          ? Promise.resolve({ sendAs: [] }) : google(readCtx, target, url, options);
      }, true);
    const { reply, replyPreviewDigest } = message;
    if (!reply || !replyPreviewDigest) throw new Error("No exact Gmail reply preview is available.");
    const exactReview = reviewMessage(email, "send", reply, replyPreviewDigest);
    if (exactReview.length > 10_000 || message.raw.length > 12_000) {
      throw new Error("The exact Gmail reply preview is too large to review in full.");
    }
    return { account: email, replyToMessageId, exactReview, replyPreviewDigest,
      history: { status: reply.history.status, issues: reply.history.issues },
      wire: { raw: message.raw, threadId: reply.threadId } };
  }) };
};
