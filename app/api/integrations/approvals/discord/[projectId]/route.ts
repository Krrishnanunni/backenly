export const dynamic = 'force-dynamic'

/**
 * POST /api/integrations/approvals/discord/[projectId]
 *
 * The Interactions Endpoint URL of a project's Discord app: pressed buttons and
 * /backenly commands. Public: a request counts only when it carries Discord's
 * signature under the application's public key, and any other is answered 401,
 * which Discord checks before it accepts the address.
 *
 * The address names a project because Discord's own check and a command name
 * none. One app can serve several projects of an account: a button carries the
 * project it is about, whose own key must have signed it.
 *
 * Discord waits three seconds for an answer and a decision can take longer, so
 * a press is answered at once and its outcome follows on the card or privately.
 */

import { after, NextRequest, NextResponse } from 'next/server'
import type { ProjectApprovalChannel } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { answerCommand } from '@/lib/approvals/channels/commands'
import { answerPress } from '@/lib/approvals/channels/decide'
import {
  answerDiscord,
  decodeDiscordCustomId,
  discordCommandReply,
  discordDecided,
  discordPrivate,
  EPHEMERAL,
  verifyDiscordSignature,
} from '@/lib/approvals/channels/discord'
import { channelsOf } from '@/lib/approvals/channels/dispatcher'
import { discordApprover } from '@/lib/approvals/channels/identity'
import { readSignedBody } from '@/lib/approvals/channels/signed-request'
import type { ChannelButtonPayload } from '@/lib/approvals/channels/types'
import { billingAccountOf, liveAccountProjectsWhere } from '@/lib/usage/account'

/** The most a prompt may hold and still be one Discord message with the words above it. */
const PROMPT_MAX = 1800

// Discord's own numbers for what it sends and what it is answered.
const PING = 1
const COMMAND = 2
const PRESS = 3
const PONG = { type: 1 }
const reply = (data: Record<string, unknown>) => NextResponse.json({ type: 4, data })
const privately = (text: string) => reply(discordPrivate(text))
/** The press was heard, and the message it is on may change later. */
const HEARD = { type: 6 }

const refused = () => NextResponse.json({ error: 'Invalid Discord signature' }, { status: 401 })

/** What Discord sends: the parts read here. */
interface Interaction {
  type?: number
  application_id?: string
  token?: string
  channel_id?: string
  message?: { embeds?: unknown }
  data?: { custom_id?: string; options?: Array<{ name?: string }> }
  member?: { user?: { id?: string; username?: string } }
  user?: { id?: string; username?: string }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params
  const rawBody = await readSignedBody(req)
  if (rawBody === null) return NextResponse.json({ error: 'Request too large' }, { status: 413 })
  const signedBy = (row: ProjectApprovalChannel | null): row is ProjectApprovalChannel =>
    !!row?.discordEnabled &&
    !!row.discordPublicKey &&
    verifyDiscordSignature(row.discordPublicKey, req.headers.get('x-signature-timestamp'), rawBody, req.headers.get('x-signature-ed25519'))

  let sent: Interaction | null
  try {
    sent = JSON.parse(rawBody)
  } catch {
    return refused()
  }
  const button = sent?.type === PRESS ? decodeDiscordCustomId(sent.data?.custom_id) : null
  const row = await channelsOf(button?.projectId ?? projectId)
  if (!sent || !signedBy(row)) return refused()

  if (sent.type === PING) return NextResponse.json(PONG)
  if (sent.type === COMMAND) return command(sent, row)
  if (!button) return privately('Backenly does not know this button.')
  return press(sent, button, row)
}

/**
 * A /backenly command, answered for the account's projects set up on its
 * channel with the same Discord app. Only this account's: an app's public key
 * is public, so another account could save it with this channel's ID to have
 * its own words shown here.
 */
async function command(sent: Interaction, row: ProjectApprovalChannel) {
  const account = await billingAccountOf(row.projectId)
  const channelId = sent.channel_id
  const rows = account && channelId
    ? await prisma.projectApprovalChannel.findMany({
        where: {
          discordEnabled: true,
          discordPublicKey: row.discordPublicKey,
          project: liveAccountProjectsWhere(account),
          OR: [{ discordChannelId: channelId }, { discordHighRiskChannelId: channelId }, { discordAutonomyChannelId: channelId }],
        },
        select: { projectId: true },
      })
    : []
  if (rows.length === 0) return privately('No Backenly project is connected to this channel. Ask in the channel its cards are posted to.')
  const answer = await answerCommand(sent.data?.options?.[0]?.name ?? '', rows.map((r) => r.projectId))
  return reply({ ...discordCommandReply(answer), flags: EPHEMERAL })
}

function press(sent: Interaction, button: ChannelButtonPayload, row: ProjectApprovalChannel) {
  const { id: userId = '', username } = sent.member?.user ?? sent.user ?? {}
  const to = { applicationId: sent.application_id ?? '', token: sent.token ?? '' }
  after(() => answerPress(
    {
      platform: 'discord',
      chatUser: { id: userId, name: username ? `@${username}` : 'a member of this server' },
      button,
      approver: () => discordApprover(row.discordUserMap, userId),
      promptMax: PROMPT_MAX,
    },
    {
      redraw: (outcome) => answerDiscord(to, { card: discordDecided(sent.message?.embeds, outcome) }),
      tell: (text, prompt) => answerDiscord(to, { privately: text, prompt }),
    },
  ))
  return NextResponse.json(HEARD)
}
