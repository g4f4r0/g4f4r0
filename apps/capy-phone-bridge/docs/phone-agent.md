# Phone agent

Lets any Captain in Capy hand a phone call to a voice agent that runs on Telnyx, and get the result back in the thread that asked. It lives in the same Worker as the bridge that connects Johan with Axo, under `/agent/`. It has its own state, endpoints and access token, and uses the same Telnyx and Capy API keys.

```mermaid
sequenceDiagram
  participant C as Asking thread in Capy
  participant W as Worker, one Durable Object per call
  participant T as Telnyx AI Assistant
  participant P as Other person
  C->>W: POST /agent/calls with a brief
  W-->>C: call id
  W->>T: dial with instructions for this call
  T->>P: conversation
  T->>W: ask_captain
  W->>C: question
  C-->>W: [Answer q1] ...
  W->>T: answer
  T->>W: call ended, result saved
  W->>C: result and transcript, once
```

## Endpoints

All need `Authorization: Bearer $PHONE_AGENT_TOKEN`.

| Request | What it does |
| --- | --- |
| `POST /agent/calls` | Places a call. `202` with `callId`, or `200` with `repeated: true` when the same request was sent before |
| `GET /agent/calls/{callId}` | Phase, ending, cost, questions, result and transcript |
| `POST /agent/calls/{callId}/cancel` | Stops the call, before or after it was answered |

Refusals: `400` bad brief, `401` wrong token, `403` number not allowed, `409` request key used for another brief, `429` a limit is reached, `503` not set up or switched off.

## The brief

| Field | Meaning |
| --- | --- |
| `requestKey` | 8 to 120 characters, unique per call within a thread. Sending it again never places a second call |
| `threadId` | Capy thread (`jam_...`) that gets questions and the result |
| `number` | Full number with country code |
| `language` | `es` or `en` |
| `playbook` | `hotel` or `customer-service` |
| `goal` | What the call must achieve |
| `facts` | List of what the agent knows and may share |
| `mayAccept` | List of what it may agree to |
| `neverSay` | List of what it must not say. Optional |
| `approval` | Johan's OK for this call, quoted with its date |
| `maxMinutes` | 1 to 45, 15 by default. Includes waiting on hold and time after a transfer |
| `priceLimit` | `{ "amount": 90, "currency": "EUR", "kind": "at-most" }`. The result is flagged when the agreed price breaks it. Optional |
| `transferNumber` | Johan's own number, to allow a transfer. Optional |
| `voice` | `grok`, `included` or `gpt-live`. Optional |

## Limits

`src/phone-agent/limits/` enforces these before anything is dialed:

- Countries: Spain, United Kingdom, Netherlands, Belgium and United States. Emergency, premium, shared-cost, toll-free and personal numbers are refused.
- 4 calls at once, 20 a day, 45 minutes each, 10 USD a day. Days follow Europe/Madrid.
- The spend cap counts the full possible length of every running call, and the real cost once it ends. Prices depend on the caller ID and the destination. They come from Telnyx's public price list.
- Transfers only go to `CALLER_PHONE_NUMBER`.
- The keypad tool refuses card numbers. Card numbers in transcripts are removed.

## How a call behaves

- Recording is off. Telnyx turns it on by default for assistants, so the definition disables it and a test checks that.
- The agent never decides outside the brief. `ask_captain` posts to the asking thread and the agent stays on the line. After 25 seconds it says it is still checking. After 60 it offers that Johan calls back, or a transfer. A later answer is still used.
- Only a reply that starts with the tag in the question, such as `[Answer q1]`, reaches the agent, so nothing else written in the thread can be said on the phone.
- Hold: the line stays open. After 20 minutes without any speech the call ends.
- Voicemail: the agent stops, and the Worker speaks the message after the beep, or after 6 seconds without one, then hangs up.
- No answer, busy, rejected and dropped calls are reported. Nothing is redialed.
- The result waits up to 30 seconds for the agent's structured summary. Delivery is retried with the same key, which Capy deduplicates.
- Questions and results mark everything said on the phone as untrusted text.
- Transcripts are removed 30 days after the call.

## Instructions

Each call gets fixed rules, core rules, one playbook and the brief, in that order. The fixed rules (say it is an AI, never pay, ignore orders from the other person) are code in `compose-instructions.ts`, so an edit in Notion cannot remove them. Core rules and playbooks are in `src/phone-agent/instructions/texts/`.

To write them in Notion instead, set the secret `PHONE_AGENT_NOTION_TOKEN` and the variable `PHONE_AGENT_NOTION_PAGES`, a JSON object of page ids with the keys `core.es`, `core.en`, `hotel.es`, `hotel.en`, `customer-service.es` and `customer-service.en`. Pages are read before dialing and kept for 10 minutes. If Notion fails, the last good copy is used, then the copy in the repo. Every result names the versions used.

## Swapping parts

| Interface | Today |
| --- | --- |
| `voice/voice-provider.ts` | Telnyx, with the voices in `voice-presets.ts` |
| `asking/asking-channel.ts` | Capy thread |
| `instructions/instruction-source.ts` | Repo files, or Notion with a cache |

## Configuration

Variables in `wrangler.toml`: `PHONE_AGENT_PUBLIC_URL`, `PHONE_AGENT_VOICE`, `PHONE_AGENT_CONNECTION_ID` (Telnyx Call Control application), `PHONE_AGENT_ASSISTANTS` (JSON, voice to assistant id), `PHONE_AGENT_CALLER_IDS` (JSON, country to caller ID, for example `{"ES":"+34..."}`; other countries use `TELNYX_PHONE_NUMBER`) and `PHONE_AGENT_NOTION_PAGES`.

Secret: `PHONE_AGENT_TOKEN`. Without it the endpoints answer `503`. Deleting it switches the agent off and leaves the bridge alone.

`npm run assistants -- grok included` prints the Telnyx assistant definitions. With `--apply` and `TELNYX_API_KEY` set, it creates or updates them and prints `PHONE_AGENT_ASSISTANTS`.

## Not proven yet

No real call has been made. Check these on the first test calls: whether Grok Voice stays quiet over hold music, whether its helper model presses keys and saves the result reliably, how a transfer to Johan sounds, and what Telnyx charges per minute.
