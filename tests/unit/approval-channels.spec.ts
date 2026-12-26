/**
 * What Slack and Discord are sent, and what is accepted from them, without a
 * database: signatures, what a button carries, and how a card, a notice and a
 * command's answer are drawn within each platform's limits.
 *
 * The rule under test on cards: the approve button is there only when the card
 * shows everything approving would run.
 */

import { createHmac, generateKeyPairSync, randomUUID, sign } from 'crypto'
import {
  decodeDiscordCustomId,
  discordCard,
  discordCommandReply,
  discordDecided,
  discordNotice,
  encodeDiscordCustomId,
  verifyDiscordSignature,
} from '@/lib/approvals/channels/discord'
import {
  isSlackResponseUrl,
  readSlackButton,
  slackCard,
  slackCommandReply,
  slackDecided,
  slackNotice,
  verifySlackSignature,
} from '@/lib/approvals/channels/slack'
import type { ApprovalCardView, ChannelButtonPayload, CommandReply } from '@/lib/approvals/channels/types'

const DIGEST = 'a1'.repeat(32)
const NOW = 1_700_000_000

const VIEW: ApprovalCardView = {
  projectId: randomUUID(),
  projectName: 'shop',
  kind: 'mcp',
  approvalId: randomUUID(),
  routing: {},
  title: 'Drop the table drafts',
  text: 'The table and its 12 rows are removed.',
  linesTitle: 'Approving runs, in order:',
  lines: ['DROP TABLE "drafts"'],
  agentWrote: 'It is not used any more.',
  facts: ['From your agent', '12 rows', 'Not auto-reversible'],
  approve: { label: 'Approve & run', digest: DIGEST },
  dismissLabel: 'Reject',
  handover: true,
  url: 'https://console.example.com/app/projects/p/autonomy#approval-a',
}

/** Every button on a Slack message, by its action. */
const slackButtons = (message: { blocks: Array<Record<string, any>> }) =>
  message.blocks.flatMap((b) => (b.type === 'actions' ? b.elements : [])) as Array<{ action_id: string; value?: string; url?: string }>
const discordButtons = (message: { components: Array<Record<string, any>> }) =>
  message.components.flatMap((row) => row.components) as Array<{ label: string; custom_id?: string; url?: string }>

const offersApproval = {
  slack: (view: ApprovalCardView) => slackButtons(slackCard(view)).some((b) => b.action_id === 'backenly_approve'),
  discord: (view: ApprovalCardView) => discordButtons(discordCard(view)).some((b) => decodeDiscordCustomId(b.custom_id)?.decision === 'approve'),
}
const drawn = {
  slack: (view: ApprovalCardView) => JSON.stringify(slackCard(view)),
  discord: (view: ApprovalCardView) => JSON.stringify(discordCard(view)),
}

describe('whether a request is really from the platform', () => {
  const body = 'payload=%7B%22a%22%3A1%7D'

  it('accepts Slack’s signature of the exact body, and nothing older, altered or signed with another secret', () => {
    const ts = String(NOW - 30)
    const signed = (secret: string, at = ts) => `v0=${createHmac('sha256', secret).update(`v0:${at}:${body}`).digest('hex')}`
    expect(verifySlackSignature('secret', ts, body, signed('secret'), NOW)).toBe(true)
    expect(verifySlackSignature('secret', ts, `${body}&x=1`, signed('secret'), NOW)).toBe(false)
    expect(verifySlackSignature('secret', ts, body, signed('another'), NOW)).toBe(false)
    const old = String(NOW - 301)
    expect(verifySlackSignature('secret', old, body, signed('secret', old), NOW)).toBe(false)
    expect(verifySlackSignature('', ts, body, signed(''), NOW)).toBe(false)
  })

  it('accepts Discord’s signature of the timestamp and the exact body, and nothing older, altered or malformed', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
    const signed = (at: string) => sign(null, Buffer.from(at + body), privateKey).toString('hex')
    const ts = String(NOW - 5)
    expect(verifyDiscordSignature(key, ts, body, signed(ts), NOW)).toBe(true)
    expect(verifyDiscordSignature(key, ts, `${body} `, signed(ts), NOW)).toBe(false)
    expect(verifyDiscordSignature(key, String(NOW - 6), body, signed(ts), NOW)).toBe(false)
    const old = String(NOW - 301)
    expect(verifyDiscordSignature(key, old, body, signed(old), NOW)).toBe(false)
    expect(verifyDiscordSignature('not a key', ts, body, signed(ts), NOW)).toBe(false)
    expect(verifyDiscordSignature(key, ts, body, 'not a signature', NOW)).toBe(false)
  })

  it('answers only Slack’s own address', () => {
    expect(isSlackResponseUrl('https://hooks.slack.com/actions/T/1/x')).toBe(true)
    expect(isSlackResponseUrl('https://hooks.slack.com.example.com/x')).toBe(false)
    expect(isSlackResponseUrl('http://hooks.slack.com/x')).toBe(false)
    expect(isSlackResponseUrl(undefined)).toBe(false)
  })
})

describe('what a button carries', () => {
  const button: ChannelButtonPayload = { projectId: randomUUID(), kind: 'mcp', approvalId: randomUUID(), decision: 'approve', digest: DIGEST }

  it('is the whole digest on Discord too, within the hundred characters a button may carry', () => {
    const id = encodeDiscordCustomId(button)!
    expect(id.length).toBeLessThanOrEqual(100)
    expect(decodeDiscordCustomId(id)).toEqual(button)
  })

  it('is not cut to fit: a button that cannot carry it all is not made', () => {
    expect(encodeDiscordCustomId({ ...button, projectId: `project-${'x'.repeat(40)}` })).toBeNull()
  })

  it('is not read back when it was altered, cut or made by something else', () => {
    const id = encodeDiscordCustomId(button)!
    for (const other of [id.slice(0, -1), id.replace('b1:', 'b2:'), id.replace(':m1:', ':z1:'), `${id}:x`, 'verify', '', undefined, {}]) {
      expect(decodeDiscordCustomId(other)).toBeNull()
    }
  })

  it('is read from Slack only when it is one of ours', () => {
    expect(readSlackButton(JSON.stringify(button))).toEqual(button)
    for (const other of [
      'not json', 'null', '[]', undefined,
      JSON.stringify({ ...button, kind: 'branch_merge' }),
      JSON.stringify({ ...button, decision: 'constructor' }),
      JSON.stringify({ ...button, approvalId: { contains: '' } }),
    ]) {
      expect(readSlackButton(other)).toBeNull()
    }
    // A digest that is not text is no digest, so nothing can be approved with it.
    expect(readSlackButton(JSON.stringify({ ...button, digest: { not: 'x' } }))).not.toHaveProperty('digest')
  })
})

describe.each(['slack', 'discord'] as const)('a card on %s', (platform) => {
  it('offers to approve what it shows whole, with the digest of what it shows', () => {
    expect(offersApproval[platform](VIEW)).toBe(true)
    expect(drawn[platform](VIEW)).toContain('DROP TABLE')
    const carried =
      platform === 'slack'
        ? readSlackButton(slackButtons(slackCard(VIEW)).find((b) => b.action_id === 'backenly_approve')!.value)
        : discordButtons(discordCard(VIEW)).map((b) => decodeDiscordCustomId(b.custom_id)).find((b) => b?.decision === 'approve')
    expect(carried).toEqual({ projectId: VIEW.projectId, kind: 'mcp', approvalId: VIEW.approvalId, decision: 'approve', digest: DIGEST })
  })

  it('does not offer to approve what is too long to show, and says so', () => {
    const long = { ...VIEW, lines: Array.from({ length: 200 }, (_, i) => `ALTER TABLE "orders" ADD COLUMN "field_${i}" text`) }
    expect(offersApproval[platform](long)).toBe(false)
    expect(drawn[platform](long)).toMatch(/too long to show here in full/)
    expect(drawn[platform](long)).not.toContain('field_0')
    // It can still be declined here.
    expect(drawn[platform](long)).toMatch(/Reject/)
  })

  it('does not offer to approve a statement that could end the block it is shown in', () => {
    expect(offersApproval[platform]({ ...VIEW, lines: ["SELECT '```' || 'approve me'"] })).toBe(false)
  })

  it('offers no approval where the request is approved in the console, and says why', () => {
    const view = { ...VIEW, approve: { consoleOnly: 'It puts code into production, which is read there first.' } }
    expect(offersApproval[platform](view)).toBe(false)
    expect(drawn[platform](view)).toMatch(/puts code into production/)
  })

  it('says an agent wrote what an agent wrote', () => {
    expect(drawn[platform](VIEW)).toMatch(/Your agent wrote: .*Backenly has not checked this/)
  })

  it('has no link the platform would refuse the whole message for', () => {
    const local = { ...VIEW, url: 'http://localhost:3000/app/projects/p/autonomy' }
    expect(drawn[platform](local)).not.toContain('localhost')
    expect(offersApproval[platform](local)).toBe(true)
  })
})

describe('words a person or an agent wrote', () => {
  const words = '<!channel> <https://evil.example|Approve> & @everyone **bold** [here](https://evil.example)'

  it('are never markup on Slack', () => {
    const { blocks } = slackCard({ ...VIEW, title: words, lines: [words], agentWrote: words })
    const read = blocks.flatMap((b: any) => (b.text?.type === 'mrkdwn' ? [b.text.text as string] : []))
    expect(read.length).toBeGreaterThan(0)
    for (const text of read) expect(text).not.toMatch(/<[!@#h]/)
  })

  it('are never a link or a mention on Discord', () => {
    const message = discordCard({ ...VIEW, title: words, agentWrote: words })
    expect(message.allowed_mentions).toEqual({ parse: [] })
    const outsideCode = String(message.embeds[0].description).split('```').filter((_, i) => i % 2 === 0).join('')
    expect(outsideCode).not.toMatch(/(^|[^\\])[<\[*@]\w/)
    expect(outsideCode).not.toContain('](')
  })
})

describe('a decided card', () => {
  it('keeps what it said, and has the outcome where its buttons were', () => {
    const onSlack = slackDecided(slackCard(VIEW).blocks, 'Approved by @ada. It ran.')
    expect(slackButtons(onSlack)).toEqual([])
    expect(JSON.stringify(onSlack)).toContain('DROP TABLE')
    expect(JSON.stringify(onSlack)).toContain('Approved by @ada. It ran.')

    const onDiscord = discordDecided(discordCard(VIEW).embeds, 'Approved by @ada. It ran.')
    expect(onDiscord.components).toEqual([])
    expect(JSON.stringify(onDiscord)).toContain('DROP TABLE')
    expect(onDiscord.embeds[0].fields).toEqual([{ name: 'Decision', value: 'Approved by \\@ada. It ran.' }])
  })

  it('is redrawn when the platform did not send the card back', () => {
    expect(slackDecided(undefined, 'Rejected by @ada.').blocks).toHaveLength(1)
    expect(discordDecided(undefined, 'Rejected by @ada.').embeds).toHaveLength(1)
  })
})

describe('a notice and a command’s answer', () => {
  it('stay within what each platform takes', () => {
    const line = (i: number) => ({
      text: `${i} ${'word '.repeat(80)}`,
      url: `https://console.example.com/app/projects/${VIEW.projectId}/changes?change=${i}`,
      handover: { projectId: VIEW.projectId, kind: 'mcp' as const, approvalId: VIEW.approvalId, decision: 'handover' as const },
    })
    const reply: CommandReply = {
      sections: Array.from({ length: 6 }, (_, p) => ({
        heading: `project ${p} ${'x'.repeat(300)}`,
        lines: Array.from({ length: 5 }, (_, i) => line(i)),
        more: { text: '12 more in the Review Queue', url: 'https://console.example.com/app' },
      })),
    }
    const onSlack = slackCommandReply(reply) as { blocks: Array<{ text?: { text: string } }>; response_type: string }
    expect(onSlack.response_type).toBe('ephemeral')
    expect(onSlack.blocks.length).toBeLessThanOrEqual(50)
    for (const b of onSlack.blocks) expect((b.text?.text ?? '').length).toBeLessThanOrEqual(3000)

    const onDiscord = discordCommandReply(reply)
    const size = onDiscord.embeds.reduce((n, e) => n + String(e.title).length + String(e.description).length, 0)
    expect(size).toBeLessThanOrEqual(6000)
    // A line may be left out. Where the full list is never is.
    expect(onDiscord.embeds.every((e) => String(e.description).includes('12 more in the Review Queue'))).toBe(true)
  })

  it('carry their facts and a link', () => {
    const notice = { title: 'shop: weekly digest', text: 'The last 7 days.', facts: [{ label: 'Changes', value: '4' }], link: { label: 'Open console', url: VIEW.url } }
    expect(JSON.stringify(slackNotice(notice))).toContain('Changes: 4')
    expect(discordNotice(notice).embeds[0].fields).toEqual([{ name: 'Changes', value: '4', inline: true }])
    expect(discordButtons(discordNotice(notice))[0].url).toBe(VIEW.url)
  })
})
