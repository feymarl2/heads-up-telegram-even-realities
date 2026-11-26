import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'

// Phase 2 write path (27 Nov 2026, per PHASE2-SPEC.md §5):
// digest -> message view -> draft picker -> confirm send -> sent.
// DM-only scope: the backend serves exactly one chat.

type Chat = { chatId: number; sender: string; snippet: string; text: string; ts: number }
type Digest = { chats: Chat[]; total: number }
type Screen = 'digest' | 'message' | 'drafts' | 'confirm' | 'sent'

let digest: Digest | null = null
let initialFetchFailed = false
let selected = 0
let exited = false
let activeFetch: AbortController | null = null
let screen: Screen = 'digest'
let drafts: string[] = []
let draftIndex = 0
let draftSource = ''
let statusLine = ''

const unsupportedGlyphs =
  /[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u20E3\u2713\u2714]|\u200D(?=\p{Extended_Pictographic})/gu

function clean(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(unsupportedGlyphs, '')
}

function wrap(text: string, width: number, maxLines: number): string[] {
  const words = clean(text).split(' ')
  const lines: string[] = []
  let line = ''
  for (const word of words) {
    if ((line + ' ' + word).trim().length > width) {
      lines.push(line.trim())
      line = word
      if (lines.length >= maxLines) break
    } else {
      line = (line + ' ' + word).trim()
    }
  }
  if (lines.length < maxLines && line) lines.push(line)
  if (lines.length === maxLines) lines[maxLines - 1] = lines[maxLines - 1].slice(0, width - 3) + '...'
  return lines
}

function currentChat(): Chat | null {
  return digest?.chats[selected] ?? null
}

function screenContent(): string {
  if (screen === 'sent') return 'Sent\n\nReturning to digest...'
  if (screen === 'confirm') {
    const draft = drafts[draftIndex] ?? ''
    return ['SEND THIS?', '', ...wrap(draft, 52, 5), '', 'TAP = SEND · DBL-TAP = CANCEL'].join('\n')
  }
  if (screen === 'drafts') {
    if (!drafts.length) return 'DRAFTS\n\nLoading drafts...'
    const label = draftIndex >= drafts.length ? 'dictate (voice — Day 4)' : `DRAFT ${draftIndex + 1}/${drafts.length}`
    const body = draftIndex >= drafts.length ? 'Voice input is not wired yet.' : drafts[draftIndex]
    return [label + (draftSource === 'template' ? ' · offline' : ''), '', ...wrap(body, 52, 4), '', 'tap: send? · swipe: next draft'].join('\n')
  }
  if (screen === 'message') {
    const chat = currentChat()
    if (!chat) return 'MESSAGE\n\nNo message.\n\ndbl-tap: back'
    const time = new Date(chat.ts * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    return [`${clean(chat.sender)} · ${time}`, '', ...wrap(chat.text, 52, 6), '', 'tap: get drafts · dbl-tap: back'].join('\n')
  }
  // digest
  if (!digest) {
    return initialFetchFailed
      ? 'TELEGRAM · offline\nBackend unreachable.\nCheck :3000.\n\ntap: retry'
      : 'TELEGRAM · loading...'
  }
  const lines = [digest.total > 0 ? `TELEGRAM · ${digest.total} new` : 'TELEGRAM · All caught up']
  const first = Math.max(0, selected - 2)
  for (let index = first; index < first + 3; index += 1) {
    const chat = digest.chats[index]
    if (!chat) break
    const prefix = index === selected ? '> ' : '  '
    lines.push(clean(`${prefix}${chat.sender}: ${chat.snippet}`).slice(0, 60))
  }
  if (statusLine) lines.push(statusLine)
  lines.push('tap: open · swipe: next')
  return lines.join('\n')
}

const bridge = await waitForEvenAppBridge()

const mainText = new TextContainerProperty({
  xPosition: 0,
  yPosition: 0,
  width: 576,
  height: 288,
  borderWidth: 0,
  borderColor: 5,
  paddingLength: 4,
  containerID: 1,
  containerName: 'main',
  content: screenContent(),
  isEventCapture: 1,
})

const result = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [mainText],
  }),
)

console.log('Page created:', result === 0 ? 'success' : `failed (${result})`)

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function render(): Promise<void> {
  if (exited) return
  try {
    await bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: 1,
        containerName: 'main',
        content: screenContent(),
      }),
    )
  } catch (error) {
    console.log(`Screen update failed: ${errorMessage(error)}`)
  }
}

async function postJson(path: string, body: unknown, timeoutMs: number): Promise<any> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:3000${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`)
    return data
  } finally {
    window.clearTimeout(timeout)
  }
}

async function fetchDigest(): Promise<void> {
  if (exited) return
  activeFetch?.abort()
  const controller = new AbortController()
  activeFetch = controller
  const timeout = window.setTimeout(() => controller.abort(), 3000)
  try {
    const response = await fetch('http://127.0.0.1:3000/digest', { method: 'GET', signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const next: Digest = await response.json()
    if (exited || activeFetch !== controller) return
    if (!next || !Number.isFinite(next.total) || !Array.isArray(next.chats)) throw new Error('Invalid digest response')
    digest = next
    selected = Math.min(selected, Math.max(0, next.chats.length - 1))
  } catch (error) {
    if (exited || activeFetch !== controller) return
    if (!digest) initialFetchFailed = true
    console.log(`Digest fetch failed: ${errorMessage(error)}`)
  } finally {
    window.clearTimeout(timeout)
    if (activeFetch === controller) activeFetch = null
  }
  await render()
}

async function loadDrafts(): Promise<void> {
  const chat = currentChat()
  if (!chat) return
  screen = 'drafts'
  drafts = []
  draftIndex = 0
  await render()
  try {
    const data = await postJson('/draft', { chatId: chat.chatId }, 12000)
    drafts = Array.isArray(data?.drafts) ? data.drafts.map((d: unknown) => clean(String(d)).slice(0, 140)) : []
    draftSource = String(data?.source || '')
    if (!drafts.length) throw new Error('empty drafts')
  } catch (error) {
    console.log(`Draft fetch failed: ${errorMessage(error)}`)
    drafts = ['OK', 'On my way', 'Thanks!']
    draftSource = 'template'
  }
  await render()
}

async function sendDraft(): Promise<void> {
  const chat = currentChat()
  const text = drafts[draftIndex]
  if (!chat || !text) return
  try {
    await postJson('/send', { chatId: chat.chatId, text }, 8000)
    screen = 'sent'
    statusLine = ''
    await render()
    window.setTimeout(() => {
      if (screen === 'sent') {
        screen = 'digest'
        void fetchDigest()
      }
    }, 2000)
  } catch (error) {
    console.log(`Send failed: ${errorMessage(error)}`)
    statusLine = 'Send failed — try again'
    screen = 'drafts'
    await render()
  }
}

async function shutDown(): Promise<void> {
  try {
    await bridge.shutDownPageContainer(1)
  } catch (error) {
    console.log(`Page shutdown failed: ${errorMessage(error)}`)
  }
}

// CLICK_EVENT is 0 and protobuf omits zero-value fields, so a single tap
// arrives with `eventType` undefined; resolve the default INSIDE the
// envelope check (see Phase 1 note).
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

const refreshTimer = window.setInterval(() => {
  if (screen === 'digest') void fetchDigest()
}, 30_000)

const unsubscribe = bridge.onEvenHubEvent(event => {
  const sysType = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)

  if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    // Double-tap: back one screen; on digest it exits (Phase 1 behaviour).
    if (screen === 'confirm') screen = 'drafts'
    else if (screen === 'drafts') screen = 'message'
    else if (screen === 'message' || screen === 'sent') screen = 'digest'
    else {
      void shutDown()
      return
    }
    void render()
    return
  }

  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    exited = true
    window.clearInterval(refreshTimer)
    activeFetch?.abort()
    unsubscribe()
    return
  }

  const scrollDown = sysType === OsEventTypeList.SCROLL_BOTTOM_EVENT || textType === OsEventTypeList.SCROLL_BOTTOM_EVENT
  const scrollUp = sysType === OsEventTypeList.SCROLL_TOP_EVENT || textType === OsEventTypeList.SCROLL_TOP_EVENT
  if (scrollDown || scrollUp) {
    if (screen === 'digest') {
      const count = Math.max(1, digest?.chats.length ?? 0)
      selected = (selected + (scrollDown ? 1 : count - 1)) % count
    } else if (screen === 'drafts') {
      const count = drafts.length + 1 // + dictate entry (Day 4 mock)
      draftIndex = (draftIndex + (scrollDown ? 1 : count - 1)) % count
    } else if (screen === 'message' && scrollUp) {
      screen = 'digest'
    }
    void render()
    return
  }

  if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
    if (screen === 'digest') {
      if (currentChat()) {
        screen = 'message'
        void render()
      } else {
        void fetchDigest()
      }
    } else if (screen === 'message') {
      void loadDrafts()
    } else if (screen === 'drafts') {
      if (draftIndex < drafts.length) {
        screen = 'confirm'
        void render()
      }
    } else if (screen === 'confirm') {
      void sendDraft()
    }
  }
})

void fetchDigest()
