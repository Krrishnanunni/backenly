/**
 * What the approval channels post and decide, the same for Slack and Discord.
 * Each platform draws these its own way (./slack.ts, ./discord.ts).
 */

export type ChatPlatform = 'slack' | 'discord'

export const PLATFORM_NAME: Record<ChatPlatform, string> = { slack: 'Slack', discord: 'Discord' }

/** What a card asks about: a call an agent (or Backenly) asked to run, or the repair of a finding. */
export type ApprovalKind = 'mcp' | 'health_finding'

export type ApprovalDecision = 'approve' | 'reject' | 'handover'

/** What a button on a card carries back. */
export interface ChannelButtonPayload {
  projectId: string
  kind: ApprovalKind
  approvalId: string
  decision: ApprovalDecision
  /** The version of the request the card showed. Approving needs it, and runs nothing when the request has changed. */
  digest?: string
}

/** The card "Send test card" posts. Its buttons are checked like any other's, and decide nothing. */
export const TEST_CARD_ID = 'test-card'

/** Which of a project's channels a message belongs in. */
export interface Routing {
  /** Hard to reverse, or a critical finding: the high-risk channel, when there is one. */
  highRisk?: boolean
  /** Raised by Backenly's own checks: the autonomy channel, when there is one. */
  autonomy?: boolean
}

/**
 * A request as a card shows it, before a platform draws it. Every string here
 * is plain text, and each platform escapes it, so nothing an agent wrote or a
 * table is named can become a link or a mention.
 */
export interface ApprovalCardView {
  projectId: string
  projectName: string
  kind: ApprovalKind
  approvalId: string
  routing: Routing
  /** What approving does, as a sentence. */
  title: string
  /** Backenly's words about it. */
  text: string
  /** What introduces `lines`. */
  linesTitle: string
  /** What approving runs, in order. Shown whole, or the card is not approved from chat. */
  lines: string[]
  /** What the agent wrote about its request, which Backenly has not checked. It never runs. */
  agentWrote: string
  facts: string[]
  /**
   * The approve button, or why this one is approved in the console: a person
   * must be able to read everything an approval runs, and chat cannot always
   * show it.
   */
  approve: { label: string; digest: string } | { consoleOnly: string }
  dismissLabel: string
  /** Whether "Hand over to agent" is offered. */
  handover: boolean
  /** Where it is in the console's Review Queue. */
  url: string
}

/** A message with nothing to press but a link: a deploy, a quota, a digest. Plain text throughout. */
export interface NoticeView {
  title: string
  text: string
  facts?: Array<{ label: string; value: string }>
  link: { label: string; url: string }
}

/** The answer to a /backenly command, seen only by the person who typed it. */
export interface CommandReply {
  sections: Array<{
    heading: string
    lines: Array<{ text: string; url?: string; handover?: ChannelButtonPayload }>
    /** What the list leaves out, and where it is. */
    more?: { text: string; url: string }
  }>
}

/** A page of the console. The console's address is the server's own setting, never a request's. */
export function appUrl(path: string): string {
  return `${(process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '')}/app/${path}`
}

/** A project's page in the console. */
export const consoleUrl = (projectId: string, page = 'autonomy') => appUrl(`projects/${encodeURIComponent(projectId)}/${page}`)

/** One line of text: a name or a sentence that must not break out of the line it is set on. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Cut to `max` characters, with a mark where it was cut. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

/**
 * Whether a chat platform will take this link. Both refuse the whole message
 * when a link in it is not a public address, as a console on localhost is not.
 */
export function isPublicUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url)
    return (protocol === 'https:' || protocol === 'http:') && hostname.includes('.')
  } catch {
    return false
  }
}
