export const dynamic = 'force-dynamic'

/**
 * POST /api/integrations/approvals/slack
 *
 * Where a project's Slack app sends pressed buttons and /backenly commands.
 * Public: a request counts only when it carries Slack's signature under the
 * signing secret of the project it names. Any other is answered 401.
 *
 * Slack waits three seconds for an answer and a decision can take longer, so a
 * press is answered at once and its outcome follows on the card or privately.
 */

import { after, NextRequest, NextResponse } from 'next/server'
import type { ProjectApprovalChannel } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { answerCommand } from '@/lib/approvals/channels/commands'
import { answerPress } from '@/lib/approvals/channels/decide'
import { channelsOf, openSecret } from '@/lib/approvals/channels/dispatcher'
import { slackApprover } from '@/lib/approvals/channels/identity'
import { readSignedBody } from '@/lib/approvals/channels/signed-request'
import {
  answerSlack,
  isSlackResponseUrl,
  OPEN_CONSOLE_ACTION,
  readSlackButton,
  slackCommandReply,
  slackDecided,
  verifySlackSignature,
} from '@/lib/approvals/channels/slack'

/** The most a prompt may hold and still be one Slack message. */
const PROMPT_MAX = 3500

const refused = () => NextResponse.json({ error: 'Invalid Slack signature' }, { status: 401 })

/** What Slack sends when a button is pressed: the parts read here. */
interface SlackPress {
  type?: string
  user?: { id?: string; username?: string; name?: string }
  team?: { id?: string } | null
  response_url?: string
  message?: { blocks?: unknown }
  actions?: Array<{ action_id?: string; value?: string }>
}

export async function POST(req: NextRequest) {
  const rawBody = await readSignedBody(req)
  if (rawBody === null) return NextResponse.json({ error: 'Request too large' }, { status: 413 })
  const signedBy = (row: ProjectApprovalChannel | null): row is ProjectApprovalChannel => {
    const secret = row?.slackEnabled ? openSecret(row.slackSigningSecretEnc) : null
    return !!secret && verifySlackSignature(secret, req.headers.get('x-slack-request-timestamp'), rawBody, req.headers.get('x-slack-signature'))
  }
  const form = new URLSearchParams(rawBody)
  const pressed = form.get('payload')
  return pressed ? press(pressed, signedBy) : command(form, signedBy)
}

/** A /backenly command: answered for the projects set up on its channel whose secret signed it. */
async function command(form: URLSearchParams, signedBy: (row: ProjectApprovalChannel | null) => boolean) {
  const channelId = form.get('channel_id')
  if (!form.get('command') || !channelId) return NextResponse.json({ error: 'Not a Slack command or button' }, { status: 400 })
  const rows = await prisma.projectApprovalChannel.findMany({
    where: {
      slackEnabled: true,
      project: { deletedAt: null },
      OR: [{ slackChannelId: channelId }, { slackHighRiskChannelId: channelId }, { slackAutonomyChannelId: channelId }],
    },
  })
  const projectIds = rows.filter(signedBy).map((row) => row.projectId)
  if (projectIds.length === 0) {
    // The same words whether no project uses the channel or none signed this,
    // so the answer tells a stranger nothing about who uses Backenly where.
    return NextResponse.json({
      response_type: 'ephemeral',
      text: 'No Backenly project is connected to this channel with this Slack app. A project admin can check both in Project settings, under Approval channels.',
    })
  }
  return NextResponse.json(slackCommandReply(await answerCommand(form.get('text') ?? '', projectIds)))
}

async function press(payload: string, signedBy: (row: ProjectApprovalChannel | null) => row is ProjectApprovalChannel) {
  let sent: SlackPress | null
  try {
    sent = JSON.parse(payload)
  } catch {
    return NextResponse.json({ error: 'Invalid Slack payload' }, { status: 400 })
  }
  const action = sent?.actions?.[0]
  // A link button's press is reported too. There is nothing to do for it, or to say.
  if (action?.action_id === OPEN_CONSOLE_ACTION) return NextResponse.json({ ok: true })
  const button = readSlackButton(action?.value)
  if (!sent || !button) return NextResponse.json({ error: 'Not a Backenly button' }, { status: 400 })

  const row = await channelsOf(button.projectId)
  if (!signedBy(row)) return refused()

  const url = sent.response_url
  const token = openSecret(row.slackBotTokenEnc)
  const { id: userId = '', username, name = username } = sent.user ?? {}
  if (!isSlackResponseUrl(url)) return NextResponse.json({ error: 'No address to answer' }, { status: 400 })
  const { message, team } = sent
  after(() => answerPress(
    {
      platform: 'slack',
      chatUser: { id: userId, name: name ? `@${name}` : 'a member of this workspace' },
      button,
      approver: async () => token
        ? slackApprover(token, userId, team?.id)
        : { ok: false, reason: 'This project has no Slack bot token that Backenly can read. An admin can save it again in Project settings.' },
      promptMax: PROMPT_MAX,
    },
    {
      redraw: (outcome) => answerSlack(url, { card: slackDecided(message?.blocks, outcome) }),
      tell: (text, prompt) => answerSlack(url, { privately: text, prompt }),
    },
  ))
  return new NextResponse(null, { status: 200 })
}
