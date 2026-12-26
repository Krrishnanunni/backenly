/**
 * Slack: whether a request is really from it, what a button says, and how a
 * card, a notice and a command's answer are drawn in Block Kit and sent.
 *
 * Words are set as plain_text wherever Block Kit takes it, and as escaped
 * mrkdwn (`&`, `<`, `>`) where it does not, so nothing an agent wrote or a
 * table is named becomes a link or a mention.
 */

import { createHmac, timingSafeEqual } from 'crypto'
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

const SLACK_API = 'https://slack.com/api'
const MAX_SIGNATURE_AGE_SEC = 300
/** The most a section's text may hold. */
const SECTION_MAX = 3000

export type SlackBlock = Record<string, unknown>
export interface SlackMessage {
  /** What a notification shows. */
  text: string
  blocks: SlackBlock[]
}

// ── Is it Slack ──────────────────────────────────────────────────────────────

/** Slack's v0 signature: HMAC-SHA256 of the timestamp and the exact body, no older than five minutes. */
export function verifySlackSignature(
  signingSecret: string,
  timestampHeader: string | null,
  rawBody: string,
  signatureHeader: string | null,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!signingSecret || !timestampHeader || !signatureHeader) return false
  const ts = Number(timestampHeader)
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SIGNATURE_AGE_SEC) return false

  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestampHeader}:${rawBody}`, 'utf8').digest('hex')}`
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signatureHeader, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Only Slack's own address may be answered: the payload names it, and the answer carries the outcome. */
export function isSlackResponseUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith('https://hooks.slack.com/')
}

// ── Buttons ──────────────────────────────────────────────────────────────────

const KINDS: readonly ApprovalKind[] = ['mcp', 'health_finding']
const DECISIONS: readonly ApprovalDecision[] = ['approve', 'reject', 'handover']

/** The link button's own click, which Slack reports too and which needs no answer. */
export const OPEN_CONSOLE_ACTION = 'backenly_open_console'

function button(label: string, payload: ChannelButtonPayload, style?: 'primary' | 'danger'): SlackBlock {
  return {
    type: 'button',
    text: { type: 'plain_text', text: clip(label, 75), emoji: false },
    ...(style ? { style } : {}),
    action_id: `backenly_${payload.decision}`,
    value: JSON.stringify(payload),
  }
}

/** What a button's value says, or null when it is not one of ours. */
export function readSlackButton(value: unknown): ChannelButtonPayload | null {
  let p: Partial<ChannelButtonPayload> | null
  try {
    p = typeof value === 'string' ? JSON.parse(value) : null
  } catch {
    return null
  }
  if (!p || typeof p !== 'object' || typeof p.projectId !== 'string' || typeof p.approvalId !== 'string') return null
  if (!KINDS.includes(p.kind as ApprovalKind) || !DECISIONS.includes(p.decision as ApprovalDecision)) return null
  return {
    projectId: p.projectId,
    kind: p.kind as ApprovalKind,
    approvalId: p.approvalId,
    decision: p.decision as ApprovalDecision,
    ...(typeof p.digest === 'string' ? { digest: p.digest } : {}),
  }
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/** The three characters Slack reads as markup, wherever text is mrkdwn. */
export const slackText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const plain = (text: string): SlackBlock => ({ type: 'section', text: { type: 'plain_text', text, emoji: false } })
const mrkdwn = (text: string): SlackBlock => ({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } })
const small = (text: string): SlackBlock => ({ type: 'context', elements: [{ type: 'plain_text', text: clip(text, 1900), emoji: false }] })
const header = (text: string): SlackBlock => ({ type: 'header', text: { type: 'plain_text', text: clip(oneLine(text), 150), emoji: false } })

/** A link button, or nothing when the console's address is one only this machine can open. */
function link(label: string, url: string): SlackBlock[] {
  return isPublicUrl(url)
    ? [{ type: 'button', text: { type: 'plain_text', text: clip(label, 75), emoji: false }, url, action_id: OPEN_CONSOLE_ACTION }]
    : []
}

function cardBlocks(view: ApprovalCardView): SlackBlock[] {
  const id = { projectId: view.projectId, kind: view.kind, approvalId: view.approvalId }
  return [
    header(`Approval needed in ${view.projectName}`),
    mrkdwn(`*${slackText(view.title)}*`),
    ...(view.text ? [plain(view.text)] : []),
    ...(view.lines.length > 0 ? [mrkdwn(`${slackText(view.linesTitle)}\n\`\`\`\n${slackText(view.lines.join('\n'))}\n\`\`\``)] : []),
    ...(view.agentWrote ? [plain(`Your agent wrote: “${view.agentWrote}” Backenly has not checked this.`)] : []),
    small(view.facts.join(' · ')),
    ...('consoleOnly' in view.approve ? [plain(`Approve it in the console. ${view.approve.consoleOnly}`)] : []),
    {
      type: 'actions',
      elements: [
        ...('label' in view.approve ? [button(view.approve.label, { ...id, decision: 'approve', digest: view.approve.digest }, 'primary')] : []),
        button(view.dismissLabel, { ...id, decision: 'reject' }, 'danger'),
        ...(view.handover ? [button('Hand over to agent', { ...id, decision: 'handover' })] : []),
        ...link('Open console', view.url),
      ],
    },
  ]
}

/** Whether Slack takes every section, and a statement cannot end the code block it is shown in. */
function fits(view: ApprovalCardView, blocks: SlackBlock[]): boolean {
  if (view.lines.some((line) => line.includes('```'))) return false
  return blocks.every((b) => String((b.text as { text?: string } | undefined)?.text ?? '').length <= SECTION_MAX)
}

export function slackCard(view: ApprovalCardView): SlackMessage {
  const whole = cardBlocks(view)
  return {
    text: slackText(clip(oneLine(`Approval needed in ${view.projectName}: ${view.title}`), 300)),
    blocks: fits(view, whole) ? whole : cardBlocks(approvedInConsole(view, TOO_LONG)),
  }
}

/** A decided card: what it said, with the decision where its buttons were. */
export function slackDecided(blocks: unknown, outcome: string): SlackMessage {
  const said = Array.isArray(blocks) ? (blocks as SlackBlock[]).filter((b) => b?.type !== 'actions') : []
  return { text: slackText(outcome), blocks: [...said, plain(clip(outcome, SECTION_MAX))] }
}

export function slackNotice(notice: NoticeView): SlackMessage {
  return {
    text: slackText(clip(oneLine(`${notice.title}. ${notice.text}`), 300)),
    blocks: [
      header(notice.title),
      ...(notice.text ? [plain(clip(notice.text, SECTION_MAX))] : []),
      ...(notice.facts?.length
        ? [{
            type: 'section',
            fields: notice.facts.slice(0, 10).map((f) => ({ type: 'plain_text', text: clip(`${f.label}: ${f.value}`, 2000), emoji: false })),
          }]
        : []),
      ...(isPublicUrl(notice.link.url) ? [{ type: 'actions', elements: link(notice.link.label, notice.link.url) }] : []),
    ],
  }
}

export function slackCommandReply(reply: CommandReply): Record<string, unknown> {
  const blocks = reply.sections.flatMap((s) => [
    mrkdwn(`*${slackText(clip(oneLine(s.heading), 200))}*`),
    ...s.lines.map((line) => {
      const text = slackText(clip(oneLine(line.text), 600))
      return {
        ...mrkdwn(line.url && isPublicUrl(line.url) ? `<${line.url}|${text}>` : text),
        ...(line.handover ? { accessory: button('Hand over to agent', line.handover) } : {}),
      }
    }),
    ...(s.more ? [mrkdwn(isPublicUrl(s.more.url) ? `<${s.more.url}|${slackText(s.more.text)}>` : slackText(s.more.text))] : []),
  ])
  return {
    response_type: 'ephemeral',
    text: slackText(reply.sections.map((s) => s.heading).join('\n')),
    // A message holds 50 blocks.
    blocks: blocks.slice(0, 50),
  }
}

// ── Sending ──────────────────────────────────────────────────────────────────

/** Post a message to a channel. Returns why Slack refused it, or null. */
export async function postSlack(botToken: string, channelId: string, message: SlackMessage): Promise<string | null> {
  const res = await safeFetch(`${SLACK_API}/chat.postMessage`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel: channelId, unfurl_links: false, unfurl_media: false, ...message }),
  })
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
  return res.ok && data.ok ? null : data.error || `HTTP ${res.status}`
}

/**
 * Answer a pressed button: redraw the card for everyone, or say something only
 * the person who pressed it sees, with a `prompt` to copy under it when given.
 */
export async function answerSlack(
  responseUrl: string,
  answer: { card: SlackMessage } | { privately: string; prompt?: string },
): Promise<void> {
  await safeFetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      'card' in answer
        ? { replace_original: true, ...answer.card }
        : {
            response_type: 'ephemeral',
            replace_original: false,
            text: slackText(answer.privately) + (answer.prompt ? `\n\`\`\`\n${slackText(answer.prompt)}\n\`\`\`` : ''),
          },
    ),
  })
}
