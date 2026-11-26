# Heads-Up Telegram — Concept

**Hackathon:** Heads Up: Even Realities Hackathon — DoraHacks (dorahacks.io/hackathon/even-realities/detail)
**Build week:** 23–29 Nov 2026 · **Deadline:** 30 Nov 2026, 02:59 WIB (29 Nov 19:59 UTC)
**Demo Day / finalists:** 3 Dec 2026, Dubai · **Prize pool:** $10,000 USDT (10 winners) + up to 10 pairs of G2 glasses + **$1,000 Best Telegram Integration special**
**Track:** 01 Messaging & News (Telegram-first)
**Status:** PREP ONLY — no feature code before kickoff 23 Nov 15:00 WIB. This file is design, not code.
**Recon companion:** `API-RECON.md` (same folder) — every API claim here is sourced there.

---

## 1. Problem

Telegram is where the user's day happens — group chats, channels, work DMs — but every check costs a phone pull: unlock, open app, scroll, type. On the move (ojek, walking, in a meeting) that pull is rude, slow, or unsafe. The G2 glasses fix exactly this: a display you never pull out of your pocket. But no Telegram experience exists for them yet — Telegram has no glasses client, and the hackathon's own promo image shows a Telegram notification on the G2 lens. That gap is the opportunity.

## 2. User

One person, one account: the wearer, a heavy Telegram user (@Locomoi) who lives in group chats and channels and answers fast. He does not want a second inbox, a bot that talks for him, or anything that risks his account. He wants: **glance → understand → answer (or ignore) — without touching his phone.**

Non-user: nobody else's account, no strangers, no bulk messaging. The app never messages anyone the user did not already talk to, and never sends anything the user did not explicitly approve on the glasses.

## 3. Concept in one line

**A glanceable Telegram digest on the G2 lens, with AI-drafted replies you approve with one tap — and a voice reply you dictate, never type.**

Read first, write second, always user-initiated. Three verbs on glass: **READ · DRAFT · REPLY.**

## 4. Read flows (the 80%)

### 4.1 Morning / on-demand digest — "Catch me up"
- User taps temple → glasses show a 5-line digest: top 3 chats with unread, each one line (sender + first ~40 chars), plus an unread count.
- Swipe down → next chat's latest message, one screen each. Swipe up → back.
- Channel digest: channels collapse to one line each ("3 new in @channel — headline…"), never a wall of text. The backend summarises channel bursts into one line (Gemini flash-lite), so a 50-message burst costs one glance, not fifty.
- Long press → mark read / mute that chat for 1 hour (from glasses, no phone).

### 4.2 Live ping — "Something just arrived"
- New message in a pinned/important chat → a 2-line flash on the lens (sender + snippet), auto-clears in ~8 s if ignored. No buzz, no sound (glasses have no speaker) — the lens is the notification.
- Tap → open that chat's latest message full-screen. Double-tap → dismiss.
- Quiet hours + per-chat priority set on the phone (companion web UI), never on glass.

### 4.3 What it deliberately does NOT do on glass
- No full history scrolling (576×288 fits ~9 lines; history belongs on the phone).
- No images/media preview beyond a "[photo]" / "[voice 0:12]" placeholder line.
- No secret chats (Telegram excludes them from every API path — see API-RECON).

## 5. Write flows (the 20% that wins the track)

Track 01 explicitly names **AI agent reply drafting** — the write side is the differentiator, not a bonus.

### 5.1 AI-drafted reply — "Draft it, I approve it"
1. User opens a message on glass, taps once → backend drafts 3 short replies (≤140 chars each) in the user's tone, from the message + last ~5 messages of context.
2. Glasses show draft 1. Swipe down → draft 2 → draft 3 → "✎ dictate" (voice).
3. Tap the draft → **confirmation screen** ("Send this? YES / NO") → tap YES sends. Nothing ever sends without that second tap.
4. Drafts are generated server-side by Gemini 3.5 flash-lite (free tier, ~$0.30/$2.50 per 1M tokens paid tier — effectively $0 at hackathon volume). See API-RECON §4.

### 5.2 Voice reply — "Just say it"
1. Long-press temple → mic opens (G2 4-mic array, 16 kHz PCM — `audioControl(true, AudioInputSource.Glasses)`).
2. User speaks ≤30 s → audio streams to backend → transcribed locally (faster-whisper, $0) → text shown on glass for confirmation → tap to send.
3. Mic auto-closes on release / silence / 30 s cap. Mic is **off by default**; it only opens on an explicit long-press, and the lens always shows a recording indicator while open (privacy by design — no camera on G2 anyway).

### 5.3 Quick replies — "One tap, done"
- Three canned chips per context (e.g. "OK 👍" / "On my way" / "Later") — but the lens has no emoji font, so chips are text-only ("OK", "On my way", "Thanks!").
- Tap chip → confirmation → send. Fastest path for the 60% of replies that need no thought.

### 5.4 Where the message actually comes from (safety core)
- **Shipped path: Bot API companion bot.** The user adds the Heads-Up bot to the groups/channels he wants on glass (or DMs it). The bot reads only what it is a member of, replies **as the bot** — clearly labelled, zero risk to his personal account.
- **Personal mode (documented, opt-in, NOT the demo default):** read-only MTProto session for a full digest of his own chats + send-as-user only on his explicit tap. Flagged in API-RECON as account-risk: Telegram puts unofficial-client accounts under observation; spam/flood = permanent ban. Never bulk, never auto-send, strict rate limits. His main account @Locomoi is never put on the risky path without his explicit call.
- Recommendation: **ship Bot API, demo Bot API, document MTProto as the upgrade.** Judges can try the bot in 30 seconds with no account risk; the $1,000 Best Telegram special rewards a real Telegram integration, and the bot IS one.

## 6. Glance-first screen sketches (in words — 576×288, monochrome green, 16 shades)

Design law: **one idea per screen, ≤9 lines, biggest text for the newest thing, no scrolling inside a message.** Line height 27 px → max ~9–10 lines. No font-size/bold/italic/alignment controls exist — hierarchy comes from position, borders, and brevity, not typography.

| Screen | Layout (words) |
|---|---|
| **Digest (home)** | Header line: "TELEGRAM · 3 new". Then 3 rows, one per chat: bold-by-position first row = sender name, second line = snippet truncated to ~40 chars. A ">" marker on the selected row. Bottom line: "tap: open · swipe: next". |
| **Message view** | Line 1: sender + time. Lines 2–7: message body, wrapped, max ~6 lines, older lines cut with "…". Bottom line: "tap: draft · hold: voice". |
| **Draft picker** | Line 1: "DRAFT 1/3". Lines 2–5: draft text, centred by padding. Bottom line: "tap: send? · swipe: next draft". |
| **Confirm send** | Big middle text: the exact message to send (truncated to 5 lines). Bottom line, the only action: "TAP = SEND · DBL-TAP = CANCEL". Nothing else on screen — this screen must be un-missable. |
| **Voice recording** | Middle: "LISTENING…" + elapsed seconds counting up. Bottom: "release to stop". Mic-off state returns to message view. |
| **Channel digest** | One line per channel: name + count + one-line AI summary ("3 new — mint opens Friday"). No per-message rows. |
| **Empty / quiet** | "All caught up ✓" + time. One screen, no noise. |

Navigation map (temple + R1 ring, same gestures): **tap = select/confirm · double-tap = back/dismiss · swipe down = next · swipe up = previous · long-press = voice (hold) / exit (from home)**. Every screen's bottom line states its own gestures — no manual needed.

## 7. Why it wins Track 01

| Judging criterion | Weight | How Heads-Up Telegram scores |
|---|---|---|
| Usefulness | 30% | Solves the exact job the track names — messaging without pulling out the phone — for Telegram, the hackathon's own highlighted app. Digest + draft + voice covers read AND write in one loop. |
| Read + write | 25% | Both halves are first-class and demo-able live: digest on glass, draft picker, voice reply, confirm-send. Not a read-only notifier. |
| Technical execution | 20% | Real constraints handled, not waved away: 12-container page budget, 2000-char upgrade cap, 16 kHz PCM → faster-whisper, dual-gate network (whitelist + CORS), simulator-vs-hardware gaps documented and tested for. |
| UX | 15% | Glance-first by construction: ≤9 lines, one idea per screen, gestures printed on-screen, confirm-before-send everywhere, mic off by default. Built for the 576×288 monochrome reality, not a phone UI shrunk down. |
| Business + safety | 10% | $0 cost stack (free tiers + local STT); honest safety story — Bot API first, no spam, no bulk, user-initiated sends only, mic consent, no secret chats, account-risk path documented and gated. A real product story: Telegram power users → teams → paid tier later; never a demo that only works with the builder's account. |

## 8. Why it wins the $1,000 Best Telegram special

- **It is Telegram-native, not Telegram-adjacent:** the whole app is the Telegram experience — digest, drafts, voice replies — not a widget that happens to mention Telegram.
- **It uses Telegram the way Telegram wants to be used:** Bot API first (the official, sanctioned integration surface), with the MTProto personal mode honestly scoped and risk-labelled rather than hidden.
- **It is demo-able by a judge in under a minute:** add the bot to a group, message appears on the simulator lens, draft, tap, sent. No account handover, no session strings, no "trust me, it works on my phone".
- **It shows Telegram something new:** Telegram has never had a glasses client; the hackathon promo itself pictures a Telegram notification on the G2. This is the app in that picture, built out.

## 9. Build-week plan (23–29 Nov, after kickoff)

1. **Day 1 (23 Nov):** scaffold Vite + TS + SDK 0.0.12+; `app.json` (network whitelist = backend origin + api.telegram.org; permissions `network` + `g2-microphone`); simulator running; digest screen renders.
2. **Day 2:** backend — Bot API webhook (getUpdates long-poll for demo simplicity) → digest endpoint; glasses show live digest in simulator.
3. **Day 3:** draft engine — Gemini flash-lite, 3 drafts, confirm-send flow on glass.
4. **Day 4:** voice — mic capture → PCM → faster-whisper → confirm → send; quick-reply chips.
5. **Day 5:** channel summariser, quiet hours, polish; demo script + video (voiceover + music, per standing rule).
6. **Day 6–7:** hardware test if G2 available (borrowed/rented — no purchase); else simulator-only demo with honest labelling; submit 29 Nov, buffer before 30 Nov 02:59 WIB deadline.

## 10. Risks & honest limits

- **No G2 hardware in hand:** the simulator cannot do mic PCM, temple/ring input classification, or real BLE behaviour — voice + gestures are simulator-mocked and must be labelled as such in the submission. Mitigation: simulator supports tap/double-tap/swipe + basic audio flow via computer mic; video shows simulator + a phone-mirror walkthrough.
- **Bot API cannot read his existing DMs:** the digest only covers chats the bot is in. Stated openly; MTProto personal mode is the documented upgrade, not a secret workaround.
- **Latency budget:** draft must return in <2 s to feel instant on glass; flash-lite is the fastest tier, but cold starts + Telegram polling add up — keep polling tight and drafts short.
- **Review gate:** Even Hub review may check undeclared network targets — every fetch origin must be in the whitelist before pack, and dev LAN entries must be removed before release.

---

*Prep phase only. No code written, no accounts created, no logins, $0 spent. Recon: `API-RECON.md`.*
