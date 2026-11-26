# PHASE 2 SPEC — Even Realities write path (drafts + confirm-send)

**Status:** SPEC ONLY (design, 21 Nov 2026 ~03:00 WIB). No feature code written.
**Author:** Phase 2 coordinator (compliance gate — see §0).
**Applies to:** BUILD-PLAN Days 2–3 (write path + AI drafts), shifted to start **23 Nov 2026 15:00 WIB** (kickoff), because Day 1 work was already done 21–22 Nov.

---

## 0. Compliance gate — why this is a spec, not code

- BUILD-PLAN §7.2 + BUILD-NOTES §0/§4 (binding): the 21–22 Nov early start covers **kickoff re-verification, dep bump, toolchain green, backend skeleton + read-path proof ONLY**. "Full feature code (write path, drafts, voice, polish) starts when the window opens, 23 Nov." "All feature code beyond the read-path skeleton is written 23–29 Nov."
- Today is 21 Nov ~03:00 WIB. The window opens **23 Nov 15:00 WIB**. The write path is therefore **BLOCKED until 23 Nov 15:00 WIB** — this file is the complete design so the build starts the moment the window opens, with zero design time lost.
- What was DONE now (permitted): live-state verification (§6) + this spec. What was NOT done: no edits to `backend/server.js` (stubs stay 501), no edits to `app/src/main.ts`, no Gemini key placement, no `/draft` or `/send` implementation.

## 1. Scope decision (user, 21 Nov ~02:53 WIB) — DM-only digest, permanent

- **Multi-chat digest is CUT, permanently.** No top-3-chats, no group digests, no channel bursts, no Wowo-in-groups, no Hermes group-observation allowlists, no multi-chat UI — ever.
- The read path already live (backend :3000, Hermes-store feed reader, single DM chat `1109370892` "Kontol Chain") **IS the final read scope**. No read-path code change is needed for this decision: `/digest` already returns exactly 1 chat; its `slice(0, 3)` is harmless with 1 chat — leave it.
- **Consequence:** BUILD-PLAN §6 gate #5 (Wowo privacy mode / admin before demo) is **MOOT** — privacy mode only restricts what a bot sees in *groups*; the demo is a DM, which privacy mode never restricts. Flagged for parent confirmation; do not spend any effort on it.
- **Consequence for drafts:** context is the DM only — the last ~5 user rows of the single Telegram session. No per-chat routing, no chat picker beyond the one DM.
- **Consequence for sending:** every send goes to the DM chat (`chat_id 1109370892`) as Wowo the bot, labelled "bot". The user already talks to Wowo in this DM (it is his assistant gateway), so a bot reply in the DM is coherent — unlike a bot reply in a group he doesn't own.

## 2. Backend — `POST /draft`

**Contract:** `POST /draft { chatId: 1109370892 }` (messageId optional — the DM has one live thread; if supplied, it anchors context to that message) → `200 { drafts: [string, string, string], latencyMs, source: 'gemini' | 'groq' | 'template' }`.

- **Context:** backend reads the last ~5 `role='user'` rows of the latest Telegram session from its in-memory store (the same store the Hermes feed reader fills — do NOT re-query the SQLite store for drafts; the store already holds the DM text). Context = the latest message + up to 4 before it. Never send more than 5 messages to the LLM. Never log full message text (log ids + char counts only, same rule as the feed reader).
- **LLM call:** Gemini 3.5 flash-lite, server-side. System prompt (exact): "You are the user's terse reply assistant. Write 3 reply options, each ≤140 characters, matching the user's language (Indonesian/English mix as in the conversation). No emoji — the lens has no emoji font. Plain text only, one option per line, no numbering, no quotes." User prompt: the context messages, newest last, prefixed `Them:` (Wowo is the counterparty in this DM — drafts reply to Wowo's last message; in the demo the judge DMs Wowo and the wearer drafts back).
- **Parsing:** split the LLM text into lines, take the first 3 non-empty lines, truncate each to 140 chars. If fewer than 3 usable lines, pad with template fallbacks (see §4).
- **Latency budget: <2 s** end-to-end (plugin tap → drafts on glass). Measured readiness: the connector proof call (`gemini_chat.py`, 1-word reply) returned in **2.2 s** on 21 Nov ~03:00 WIB — that already eats the whole budget, so the real 3-draft call must be measured on 23 Nov with a short prompt + `--max-tokens 150`. If Gemini cannot hit <2 s, the Groq fallback (§4) becomes primary for the demo. Do not over-promise <2 s in the submission until measured.
- **Cost guard:** per-user draft cap 100/day (in-memory counter, resets daily); short context (5 messages); short outputs (≤150 output tokens). Paid-tier cost at demo volume is <$0.01/day; free tier covers the demo.
- **Error path:** Gemini 429 / timeout / empty → try Groq once → else template fallbacks. Response always carries `source` so the plugin can show a small "AI / offline" marker (honest labelling, same pattern as the simulator-mocked voice label).

## 3. Backend — `POST /send`

**Contract:** `POST /send { chatId: 1109370892, text: string }` → `200 { ok: true, message_id }` or `4xx/5xx { ok: false, error, retry_after? }`.

- **Transport:** Bot API `sendMessage` via a new `telegramPost(endpoint, body)` helper (the backend currently has only `telegramGet` — add a POST variant with the same 5 s timeout, same no-raw-error-logging rule, `Content-Type: application/json`). Token from `backend/.env` only, never logged.
- **Validation (server-side, never trust the plugin):** `chatId` must equal the DM chat id (1109370892) — reject anything else with 403 (the backend serves ONE chat; this is the anti-abuse guard). `text` non-empty string, ≤4096 chars (Telegram limit). Reject empty/overlong with 400.
- **Throttle handling:** on Telegram 429 / `retry_after`, return `{ ok:false, error:'throttled', retry_after }` and do NOT retry-burst. The plugin shows "Telegram is throttling — try again shortly" on glass (BUILD-PLAN §1.3 pattern). Bot API limits: ~30 msg/s global, ~1 msg/s per chat — the demo will never approach them; the handler exists for honesty, not for load.
- **No auto-send, ever.** The ONLY caller is the plugin's confirm screen after the second tap. No scheduled sends, no bulk, no messaging strangers.
- **Response:** return Telegram's `message_id` so the plugin can show "Sent ✓" (no emoji on glass — use the word "Sent").

## 4. Gemini key placement (PARENT task, 23 Nov — not a subagent task)

- **Problem:** the backend is a standalone Node process. The Gemini credential lives in the Muse connector store (`custom.gemini`) and **cannot be read back as a value** (CONNECTOR.md: "The stored credential cannot be read back as a value. A separate program such as Hermes cannot use this connection directly"). The backend therefore needs `GEMINI_API_KEY` in `backend/.env` by hand.
- **Safe pattern (same as the bot token, 21 Nov ~01:33):** on the sandbox, `grep` the key from `/root/.hermes/.env` (the user's own "Wowo-hermes" key, already there) to a temp file, `scp` it into `backend/.env` as a second line, delete the sandbox temp, chmod 600. The key value must NEVER enter any agent transcript, log, or file other than `backend/.env`. `backend/.gitignore` already excludes `.env`.
- **Alternative (unproven, test on 23 Nov if A stalls):** backend shells out to `gemini_chat.py` per draft call (the helper resolves the connector credential at call time). Unproven for a detached server process — do not depend on it; test it only as a fallback.
- **Groq fallback:** one-line swap in the draft function (Groq connector already connected in this workspace). Wire the swap as a config flag, not a code branch — `DRAFT_ENGINE=gemini|groq|template`.
- **Template-only offline fallback (always in place):** `["OK", "On my way", "Thanks!"]` — text-only, no emoji. Used when both LLM paths fail. Never the primary (the track explicitly rewards AI-drafted replies).

## 5. Plugin — write-path UI (state machine)

Current plugin (`app/src/main.ts`): single text container (ID 1, `isEventCapture: 1`), digest screen only, tap = refresh + `Taps: N` debug counter, swipe cycles selection, double-tap = exit, auto-refresh every 30 s. The write path reworks gestures — **tap on the digest currently means refresh; it must become "open message"**, or the write path is unreachable. Design:

| Screen | Content (576×288, ~9 lines) | Tap | Swipe down/up | Double-tap |
|---|---|---|---|---|
| **Digest** (existing, keep) | `TELEGRAM · N new` / rows (1 chat) / footer | **Open message view** (was: refresh — moved; auto-refresh every 30 s already exists, manual refresh becomes unnecessary) | Cycle selection (1 chat: no-op) | Exit (unchanged) |
| **Message view** | Sender + time; body wrapped, max ~6 lines, cut with "…" | **Get drafts** (calls `POST /draft`) | Back to digest (swipe up) / next message (swipe down, DM has one thread — cycles messages) | Back to digest |
| **Draft picker** | `DRAFT 1/3`; draft text centred; footer `tap: send? · swipe: next draft` | **Confirm screen** for this draft | Cycle drafts 1→2→3→`✎ dictate` (voice = Day 4, shows labelled mock "voice — Day 4" and does nothing yet; do NOT wire the mic in Phase 2) | Back to message view |
| **Confirm send** | The exact message (truncated to 5 lines), big in the middle; footer only: `TAP = SEND · DBL-TAP = CANCEL` | **SEND** (`POST /send`) | — (ignore) | **CANCEL** → back to draft picker |
| **Sent** | `Sent ✓` → auto-return to digest after ~2 s | — | — | Back to digest |

- **Taps debug line:** remove the `Taps: N` line from user-facing screens at Phase 2 (it was a toolchain proof artifact). Keep the counter in console logs only.
- **Fetch discipline:** same as the digest fetch — `AbortController`, 3 s timeout, `textContainerUpgrade` for flicker-free updates, exactly one `isEventCapture` container. All fetches go to the ONE backend origin (`http://127.0.0.1:3000` dev; release origin TBD) — no direct Telegram/Gemini calls from the plugin (CORS + whitelist gate).
- **Offline/error states:** draft fetch fails → show template drafts with an "offline" marker (never a blank screen); send fails → show the error on glass (`Send failed — try again`) and return to the draft picker (the draft text is preserved, never lost).
- **No emoji anywhere** (lens font has none); strip emoji from LLM output and from snippets (the `unsupportedGlyphs` regex in `main.ts` already does this — reuse it for drafts).

## 6. Verification state (checked 21 Nov ~03:00 WIB — permitted prep)

- Backend :3000 alive (PID 49274, uptime 1938 s): `/health` ok; `/digest` = 1 chat "Kontol Chain", 5 messages, latest "Gw ga tau API nya"; `/stats` feedPolls 388, feedErrors 0, feedCursor 196, shadow-poller polls 0 (disabled). `/draft`, `/send`, `/transcribe` still 501 stubs (correct — Phase 2 not built).
- Vite :5173 HTTP 200 (PID 23538). Simulator :9898 `pong` (PID 39006).
- Hermes gateway PID 28002 alive (uptime 50 min), log tail unchanged since `Connected to Telegram (polling mode)` 2026-11-20 19:05:07 UTC; conflict count unchanged (17 lowercase + 1 capitalised = 18 total, same as Worker D handover) — **zero new conflicts since the restart**.
- Gemini `gemini-3.5-flash-lite` proof call returned `OK` in **2.2 s** (connector helper `gemini_chat.py`). Reachable; latency budget (§2) still to be proven on a real 3-draft call.
- Plugin `app/src/main.ts` re-read: digest-only, no write-path code, no gesture conflicts beyond the tap-rework in §5.

## 7. Verification plan for 23 Nov (kickoff — run in this order)

1. **Prep (parent):** place `GEMINI_API_KEY` in `backend/.env` per §4 (safe pattern); confirm DoraHacks registration + GitHub repo creation are done or scheduled.
2. **Backend:** implement `telegramPost` + `POST /draft` + `POST /send` per §2–§4; restart backend (identify the listener via `ss -ltnp`, never `pgrep -f "node server.js"` — Worker D lesson); curl-test both routes (draft returns 3 drafts ≤140 chars; send delivers a test message to the DM as Wowo; measure draft latency).
3. **Plugin:** implement the §5 state machine; `npm run build` + `npx evenhub pack app.json dist` clean; fresh `out.ehpk`.
4. **Simulator E2E (the proof):** DM Wowo → digest shows it → open → draft → confirm → sent (message visible in the DM as the bot); screenshot the glasses framebuffer at each step (digest / draft picker / confirm / sent); confirm Hermes log stays clean (zero conflicts) throughout.
5. **Record:** update BUILD-NOTES.md §2 with Phase 2 results + the measured draft latency + the `.ehpk` size; update the README disclosure (Phase 2 code written 23 Nov, inside the window).

## 8. Open items / risks for 23 Nov

- **Draft latency <2 s is unproven** (proof call took 2.2 s for one word). If the real 3-draft call misses the budget, Groq becomes primary for the demo — measure first, decide on evidence.
- **Gemini key placement is a parent task** (§4) — Phase 2 cannot be tested without it. If the key cannot be placed, the Groq fallback (connector key, same problem) or the template fallback is the demo path — decide on 23 Nov, do not stall the build on it.
- **Tap-gesture rework (§5)** changes the digest screen's existing behaviour (tap = refresh → tap = open). The simulator tap round-trip must be re-verified after the change (the `Taps: N` proof from Phase 1 no longer applies).
- **Voice stays mocked/labelled** (Day 4). The draft picker's `✎ dictate` entry must visibly say so — never present it as working voice.

## 9. Musehood ideas folded (22 Nov 2026 ~05:40 WIB — spec only, no code)

- Source: Musehood seats (Gemini), task 05:32–05:33, Muse final id 113. Verdict: Rank 1 + 2 folded into this spec; Rank 3 parked.
- **Rank 1 — GlanceHUD Formatter (DEMO UTAMA):** digest reformatted as 3–5 GlanceCards, each ≤80 chars, bold/minimal symbols, inline expand for detail. Validation: rendering is via OUR plugin UI (576×288 text container, `main.ts`) — NOT a Telegram mirror — so the "third-party bot rendering" concern is moot; the digest already renders on glass (Phase 1 proof). OPEN: the 80-char cap vs actual line width — existing digest truncates snippets to 60 chars (`main.ts:41`); confirm at build whether 80 chars fit at the digest font size, else smaller font or 2-line cards. Implement in the digest screen (§5) as a formatter; keep the no-emoji rule (`unsupportedGlyphs` regex).
- **Rank 2 — Context-Adaptive Priority Digest (PELENGKAP, low effort):** pre-digest 1-click quick-check (Transit / Di Meja Kerja / Santai) selecting the digest template. State via Telegram callback query; backend picks the prompt template. Fits Phase 2 IF time remains after `/draft` + `/send`; else Phase 3. Effort: Rendah.
- **Rank 3 — 10-Second Audio Digest (PARKED):** 8–10 s voice note with each digest. Out of Phase 2 scope — voice stays mocked/labelled (Day 4, §5/§8). Revisit only if TTS proves stable; never the demo path.
- TermiX templates from the same Musehood round: reference only (Indonesian, no proof link) — auto-quoter already covers quoting; no spec change.
- Bounty list from the same round: REJECTED (4/5 OUT-listed) — not folded anywhere.
- Verify at build: simulator screenshot of GlanceHUD cards (readable, no overflow) + quick-check flow, alongside the §7 E2E proof.
