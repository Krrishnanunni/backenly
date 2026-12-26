/**
 * Discord: whether an interaction is really from it, what a button says, and
 * how a card, a notice and a command's answer are drawn in an embed and sent.
 *
 * Every word is escaped (discordText), and no message may mention anyone, so
 * nothing an agent wrote or a table is named becomes a link or a ping.
 */

import { createPublicKey, verify } from 'crypto'
import { safeFetch } from '@/lib/security/outbound-guard'
import { approvedInConsole, TOO_LONG } from './cards'
import {
  clip,
  isPublicUrl,
  oneLine,
  type ApprovalCardView,
  type ApprovalDecision,
  type ApprovalKind,
  type ChannelButtonPayload,
  type CommandReply,
  type NoticeView,
} from './types'

const DISCORD_API = 'https://discord.com/api/v10'
const MAX_SIGNATURE_AGE_SEC = 300
/** The most an embed's description may hold, and all of a message's embeds together. */
const DESCRIPTION_MAX = 4096
const EMBEDS_MAX = 6000
/** The most a button may carry back. */
const CUSTOM_ID_MAX = 100

const VIOLET = 0x8b5cf6
const RED = 0xef4444

type Json = Record<string, unknown>
export interface DiscordMessage {
  content?: string
  embeds: Json[]
  components: Json[]
  allowed_mentions: { parse: [] }
}

// ── Is it Discord ────────────────────────────────────────────────────────────

/**
 * Discord's Ed25519 signature of the timestamp and the exact body, no older
 * than five minutes. Discord also sends requests signed wrongly on purpose, to
 * see them refused.
 */
export function verifyDiscordSignature(
  publicKeyHex: string,
  timestamp: string | null,
  rawBody: string,
  signatureHex: string | null,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!publicKeyHex || !timestamp || !signatureHex) return false
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex) || !/^[0-9a-fA-F]{128}$/.test(signatureHex)) return false
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SIGNATURE_AGE_SEC) return false
  try {
    // The raw 32-byte key behind its SPKI prefix (RFC 8410).
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')])
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return verify(null, Buffer.from(`${timestamp}${rawBody}`, 'utf8'), key, Buffer.from(signatureHex, 'hex'))
  } catch {
    return false
  }
}

// ── Buttons ──────────────────────────────────────────────────────────────────

const KIND_CODE: Record<ApprovalKind, string> = { mcp: 'm', health_finding: 'h' }
const DECISION_CODE: Record<ApprovalDecision, string> = { approve: '1', reject: '0', handover: '2' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256 = /^[0-9a-f]{64}$/

/**
 * A button carries 100 characters. A request's digest must arrive whole, since
 * approving runs only a request that matches it, and written out with its two
 * ids it does not fit: the ids and the digest are packed as bytes instead,
 * each behind a letter that says what it is.
 */
function pack(value: string): string {
  if (UUID.test(value)) return `u${Buffer.from(value.replace(/-/g, ''), 'hex').toString('base64url')}`
  if (SHA256.test(value)) return `h${Buffer.from(value, 'hex').toString('base64url')}`
  return `r${value}`
}

function unpack(packed: string): string | null {
  const body = packed.slice(1)
  if (packed[0] === 'r') return /^[A-Za-z0-9_-]+$/.test(body) ? body : null
  const hex = Buffer.from(body, 'base64url').toString('hex')
  const value =
    packed[0] === 'u' && hex.length === 32
      ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      : packed[0] === 'h' && hex.length === 64
        ? hex
        : null
  // Read back only what packing it would write: never a cut or altered value.
  return value !== null && pack(value) === packed ? value : null
}

/** A button's custom_id, or null when it cannot carry all of the payload. */
export function encodeDiscordCustomId(p: ChannelButtonPayload): string | null {
  const id = [
    'b1',
    `${KIND_CODE[p.kind]}${DECISION_CODE[p.decision]}`,
    pack(p.projectId),
    pack(p.approvalId),
    ...(p.digest === undefined ? [] : [pack(p.digest)]),
  ].join(':')
  return id.length <= CUSTOM_ID_MAX && decodeDiscordCustomId(id) ? id : null
}

/** What a button's custom_id says, or null when it is not one of ours. */
export function decodeDiscordCustomId(customId: unknown): ChannelButtonPayload | null {
  if (typeof customId !== 'string') return null
  const parts = customId.split(':')
  if (parts[0] !== 'b1' || (parts.length !== 4 && parts.length !== 5)) return null
  const kind = (Object.keys(KIND_CODE) as ApprovalKind[]).find((k) => KIND_CODE[k] === parts[1][0])
  const decision = (Object.keys(DECISION_CODE) as ApprovalDecision[]).find((d) => DECISION_CODE[d] === parts[1][1])
  if (!kind || !decision || parts[1].length !== 2) return null
  const [projectId, approvalId, digest] = parts.slice(2).map(unpack)
  if (!projectId || !approvalId || (parts.length === 5 && !digest)) return null
  return { projectId, kind, approvalId, decision, ...(digest ? { digest } : {}) }
}

const STYLE = { primary: 1, secondary: 2, success: 3, danger: 4, link: 5 } as const

function button(label: string, payload: ChannelButtonPayload, style: keyof typeof STYLE): Json[] {
  const customId = encodeDiscordCustomId(payload)
  return customId ? [{ type: 2, style: STYLE[style], label: clip(label, 80), custom_id: customId }] : []
}

const link = (label: string, url: string): Json[] =>
  isPublicUrl(url) ? [{ type: 2, style: STYLE.link, label: clip(label, 80), url }] : []

const row = (buttons: Json[]): Json[] => (buttons.length ? [{ type: 1, components: buttons }] : [])

// ── Drawing ──────────────────────────────────────────────────────────────────

/** Text with everything Discord reads as markdown, a link or a mention escaped. */
export const discordText = (text: string) => text.replace(/[\\`*_~|<>#[\]():@]/g, '\\$&')

const message = (embeds: Json[], components: Json[] = []): DiscordMessage => ({
  embeds,
  components,
  allowed_mentions: { parse: [] },
})

function cardMessage(view: ApprovalCardView): DiscordMessage {
  const id = { projectId: view.projectId, kind: view.kind, approvalId: view.approvalId }
  return message(
    [{
      title: clip(oneLine(`Approval needed in ${discordText(view.projectName)}`), 250),
      description: [
        `**${discordText(view.title)}**`,
        discordText(view.text),
        view.lines.length > 0 ? `${discordText(view.linesTitle)}\n\`\`\`sql\n${view.lines.join('\n')}\n\`\`\`` : '',
        view.agentWrote ? `Your agent wrote: “${discordText(view.agentWrote)}” Backenly has not checked this.` : '',
        'consoleOnly' in view.approve ? `Approve it in the console. ${discordText(view.approve.consoleOnly)}` : '',
      ].filter(Boolean).join('\n\n'),
      color: view.routing.highRisk ? RED : VIOLET,
      footer: { text: clip(view.facts.join(' · '), 500) },
    }],
    row([
      ...('label' in view.approve ? button(view.approve.label, { ...id, decision: 'approve', digest: view.approve.digest }, 'success') : []),
      ...button(view.dismissLabel, { ...id, decision: 'reject' }, 'danger'),
      ...(view.handover ? button('Hand over to agent', { ...id, decision: 'handover' }, 'secondary') : []),
      ...link('Open console', view.url),
    ]),
  )
}

/** Whether Discord takes the whole card, its approve button included, and a statement cannot end its code block. */
function fits(view: ApprovalCardView, drawn: DiscordMessage): boolean {
  if (view.lines.some((line) => line.includes('```'))) return false
  if (String(drawn.embeds[0].description).length > DESCRIPTION_MAX) return false
  const buttons = (drawn.components[0]?.components ?? []) as Json[]
  return !('label' in view.approve) || buttons.some((b) => b.style === STYLE.success)
}

export function discordCard(view: ApprovalCardView): DiscordMessage {
  const whole = cardMessage(view)
  return fits(view, whole) ? whole : cardMessage(approvedInConsole(view, TOO_LONG))
}

/** A decided card: what it said, with the decision in place of its buttons. */
export function discordDecided(embeds: unknown, outcome: string): DiscordMessage {
  const said = (Array.isArray(embeds) ? embeds[0] : null) as { title?: string; description?: string; color?: number; footer?: { text?: string } } | null
  return message([{
    ...(said?.title ? { title: said.title } : {}),
    ...(said?.description ? { description: said.description } : {}),
    ...(said?.color !== undefined ? { color: said.color } : {}),
    fields: [{ name: 'Decision', value: clip(discordText(outcome), 1024) }],
    ...(said?.footer?.text ? { footer: { text: said.footer.text } } : {}),
  }])
}

export function discordNotice(notice: NoticeView): DiscordMessage {
  return message(
    [{
      title: clip(oneLine(discordText(notice.title)), 256),
      ...(notice.text ? { description: clip(discordText(notice.text), DESCRIPTION_MAX) } : {}),
      color: VIOLET,
      ...(notice.facts?.length
        ? { fields: notice.facts.slice(0, 25).map((f) => ({ name: clip(discordText(f.label), 256), value: clip(discordText(f.value), 500), inline: true })) }
        : {}),
    }],
    row(link(notice.link.label, notice.link.url)),
  )
}

export function discordCommandReply(reply: CommandReply): DiscordMessage {
  const at = (text: string, url: string | undefined) =>
    url && isPublicUrl(url) ? `[${discordText(text)}](${url})` : discordText(text)
  const sections = reply.sections.slice(0, 10).map((s) => ({
    title: clip(oneLine(discordText(s.heading)), 256),
    lines: s.lines.map((line) => at(clip(oneLine(line.text), 200), line.url)),
    more: s.more ? at(s.more.text, s.more.url) : '',
  }))
  // All of a message's embeds share 6,000 characters. Where each full list is
  // always fits; a line that does not is left out.
  let left = EMBEDS_MAX - sections.reduce((n, s) => n + s.title.length + s.more.length + 1, 0)
  const fitsIn = (line: string) => {
    if (line.length + 1 > left) return false
    left -= line.length + 1
    return true
  }
  const embeds = sections.map((s) => {
    const description = [...s.lines.filter(fitsIn), ...(s.more ? [s.more] : [])].join('\n')
    return { title: s.title, ...(description ? { description } : {}), color: VIOLET }
  })
  const handover = reply.sections.flatMap((s) => s.lines).find((line) => line.handover)?.handover
  return message(embeds, handover ? row(button('Hand over the first to agent', handover, 'secondary')) : [])
}

/** What only the person who pressed a button or typed a command sees. */
export const EPHEMERAL = 64

export function discordPrivate(text: string, prompt?: string): Json {
  return {
    content: clip(discordText(text), 1900) + (prompt ? `\n\`\`\`\n${prompt}\n\`\`\`` : ''),
    flags: EPHEMERAL,
    allowed_mentions: { parse: [] },
  }
}

// ── Sending ──────────────────────────────────────────────────────────────────

const send = (method: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  safeFetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

/** Post a message to a channel. Returns why Discord refused it, or null. */
export async function postDiscord(botToken: string, channelId: string, msg: DiscordMessage): Promise<string | null> {
  const res = await send('POST', `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`, msg, { Authorization: `Bot ${botToken}` })
  if (res.ok) return null
  const body = (await res.json().catch(() => ({}))) as { message?: string }
  return body.message || `HTTP ${res.status}`
}

/** Where an interaction is answered after its first answer: its own token, good for fifteen minutes. */
export interface DiscordReplyTo {
  applicationId: string
  token: string
}

/** Answer a pressed button: redraw the card for everyone, or say something only the person who pressed it sees. */
export async function answerDiscord(
  to: DiscordReplyTo,
  answer: { card: DiscordMessage } | { privately: string; prompt?: string },
): Promise<void> {
  const base = `${DISCORD_API}/webhooks/${encodeURIComponent(to.applicationId)}/${encodeURIComponent(to.token)}`
  if ('card' in answer) await send('PATCH', `${base}/messages/@original`, answer.card)
  else await send('POST', base, discordPrivate(answer.privately, answer.prompt))
}
