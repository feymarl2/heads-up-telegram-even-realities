# Heads-Up Telegram — Even Realities G2

A glanceable Telegram digest on the Even Realities G2 lens, with AI-drafted
replies you approve with one tap. Read first, write second, always
user-initiated: **READ · DRAFT · REPLY**.

Built for the Heads Up: Even Realities Hackathon (DoraHacks), Track 01 —
Messaging & News.

## What it does

- **Digest on glass** — your latest Telegram DM, one glance: sender, snippet,
  unread count. Tap to open the message full-screen.
- **AI drafts** — tap once and the backend drafts 3 short replies (≤140 chars)
  in your language mix, from the last few messages of context. Swipe through
  them on the lens.
- **Confirm before send** — nothing ever sends without the second tap on the
  confirm screen. Double-tap cancels at every step.
- **Honest offline path** — if the AI call fails, the lens shows template
  replies labelled "offline" instead of a blank screen.

Scope is deliberately narrow and safe: **one personal DM only**, served by a
companion bot (Bot API — Telegram's official integration surface). No bulk
messaging, no strangers, no auto-send, no secret chats.

## Architecture

```
Telegram DM ──► companion bot (Wowo) ──► assistant store
                                              │ (read-only tail, 5 s)
G2 plugin ──► backend :3000 ──► /digest ──────┘
   (Even Hub SDK,        ├────► /draft ──► Gemini 3.5 flash-lite (3 drafts)
    one text container)  └────► /send  ──► Bot API sendMessage (confirm-only)
```

- **Plugin** (`app/`): Vite + TypeScript + Even Hub SDK 0.0.16. One
  full-canvas text container, `textContainerUpgrade` for flicker-free
  updates, exactly one event-capture container. Gestures: tap = open/confirm,
  swipe = next, double-tap = back (exit from digest).
- **Backend** (`backend/`): Node built-ins only, zero dependencies. Reads the
  assistant's message store read-only (snapshot-copy pattern — zero extra
  Telegram polling, so it can never collide with the assistant's own
  long-poll). `/draft` calls Gemini server-side with a 100/day cap and a
  template fallback; `/send` validates the single served chat server-side
  and handles Telegram 429/`retry_after` without retry bursts.
- **Privacy**: message text is never logged (ids + char counts only); the bot
  token lives only in `backend/.env` (gitignored, chmod 600); the plugin
  talks to exactly one whitelisted backend origin.

## Run it

```bash
# backend
cd backend && cp .env.example .env   # add your bot token
DISABLE_POLLER=1 node server.js      # http://127.0.0.1:3000

# plugin + simulator
cd app && npm install && npm run dev
npm run simulate                     # or: evenhub qr for real glasses

# package
npm run pack                         # produces out.ehpk
```

## Honest limits

- No G2 hardware in hand: the demo runs in the official simulator. Voice
  dictation is shown as a labelled "Day 4" entry and is **not** wired.
- Draft latency measured at ~2.7 s end-to-end (Gemini flash-lite) — usable,
  not instant; stated plainly rather than rounded down.
- The digest covers the one DM the bot serves. A personal-mode MTProto
  upgrade is documented in `CONCEPT.md` and deliberately not shipped
  (account-risk).

## Disclosure — what existed before 23 Nov

Per the hackathon rule ("say in your README what existed before Nov 23"):

- The official Even Hub `minimal` template (MIT) and toolchain verification
  (simulator render, tap round-trip, build + pack).
- Design/recon docs (`CONCEPT.md`, `API-RECON.md`, `BUILD-PLAN.md`).
- 21–22 Nov, ahead of the window at the team's own order: dependency bump,
  toolchain re-verification, backend skeleton + read-path proof (digest via
  the read-only store tail).
- The write path (`/draft`, `/send`, draft picker, confirm-send UI) and all
  Phase 2 feature code were written inside the build window (23–29 Nov),
  finished 27 Nov.
