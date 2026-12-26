export const dynamic = 'force-dynamic'

/**
 * A project's Slack and Discord approval channels (lib/approvals/channels).
 *
 * GET  the settings. Secrets are never sent back, only whether they are saved.
 * PUT  save them. A field left out keeps its value, an empty one is cleared,
 *      and an empty secret keeps the one that is saved.
 * POST { channel: 'slack' | 'discord' }  post a test card there
 *      { action: 'send_digest' }         post the digest now
 *
 * Saving and posting take an admin: these settings say who may approve what
 * agents ask for.
 */

import { NextRequest, NextResponse } from 'next/server'
import { Prisma, type ProjectApprovalChannel } from '@prisma/client'
import { z } from 'zod'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { prisma } from '@/lib/db/prisma'
import { roleAtLeast } from '@/lib/edition'
import { JWTSecretManager } from '@/lib/services/jwtSecretManager'
import { sendDigest } from '@/lib/approvals/channels/alerts'
import { testCard } from '@/lib/approvals/channels/cards'
import { discordCard } from '@/lib/approvals/channels/discord'
import { channelsOf, postTo } from '@/lib/approvals/channels/dispatcher'
import { slackCard } from '@/lib/approvals/channels/slack'
import { PLATFORM_NAME } from '@/lib/approvals/channels/types'

/** Text that is stored as nothing when it is cleared. */
const text = (shape: RegExp, message: string) =>
  z.string().trim().refine((v) => v === '' || shape.test(v), message).transform((v) => v || null)

const slackChannel = text(/^[CGD][A-Z0-9]{6,24}$/, 'A Slack channel ID looks like C0123456789. It is at the end of the channel’s details.')
const discordChannel = text(/^\d{15,25}$/, 'A Discord channel ID is a long number. Turn on Developer Mode, then right-click the channel and copy its ID.')
const secret = z.string().trim().max(500, 'That is too long to be a token or a secret.')

const Settings = z.object({
  slackEnabled: z.boolean(),
  slackChannelId: slackChannel,
  slackHighRiskChannelId: slackChannel,
  slackAutonomyChannelId: slackChannel,
  slackBotToken: secret.refine((v) => v === '' || v.startsWith('xoxb-'), 'Slack’s bot token starts with xoxb-.'),
  slackSigningSecret: secret,
  discordEnabled: z.boolean(),
  discordChannelId: discordChannel,
  discordHighRiskChannelId: discordChannel,
  discordAutonomyChannelId: discordChannel,
  discordBotToken: secret,
  discordPublicKey: text(/^[0-9a-fA-F]{64}$/, 'The Discord public key is 64 characters long, from the application’s General Information page.'),
  discordUserMap: z
    .record(
      z.string().regex(/^\d{15,25}$/, 'A Discord user ID is a long number.'),
      z.string().trim().toLowerCase().email('Enter the email the person signs in to Backenly with.'),
    )
    .refine((map) => Object.keys(map).length <= 200, 'At most 200 people can be listed.'),
  alertQuotaWarnings: z.boolean(),
  alertDeploys: z.boolean(),
  digestEnabled: z.boolean(),
  digestFrequency: z.enum(['daily', 'weekly']),
}).partial()

const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status })
/** Slack or Discord refused what the settings as saved asked for: an answer about them, not a fault of this server. */
const NOT_TAKEN = 422

function shown(row: ProjectApprovalChannel | null, admin: boolean) {
  return {
    slackEnabled: row?.slackEnabled ?? false,
    slackChannelId: row?.slackChannelId ?? '',
    slackHighRiskChannelId: row?.slackHighRiskChannelId ?? '',
    slackAutonomyChannelId: row?.slackAutonomyChannelId ?? '',
    hasSlackBotToken: !!row?.slackBotTokenEnc,
    hasSlackSigningSecret: !!row?.slackSigningSecretEnc,
    discordEnabled: row?.discordEnabled ?? false,
    discordChannelId: row?.discordChannelId ?? '',
    discordHighRiskChannelId: row?.discordHighRiskChannelId ?? '',
    discordAutonomyChannelId: row?.discordAutonomyChannelId ?? '',
    discordPublicKey: row?.discordPublicKey ?? '',
    hasDiscordBotToken: !!row?.discordBotTokenEnc,
    // People's emails: for the admins who keep the list.
    discordUserMap: admin ? row?.discordUserMap ?? {} : {},
    alertQuotaWarnings: row?.alertQuotaWarnings ?? true,
    alertDeploys: row?.alertDeploys ?? false,
    digestEnabled: row?.digestEnabled ?? false,
    digestFrequency: row?.digestFrequency === 'daily' ? 'daily' : 'weekly',
    lastDigestSentAt: row?.lastDigestSentAt?.toISOString() ?? null,
  }
}

export const GET = withProjectAccess(async (_req: NextRequest, { project, projectId }) =>
  NextResponse.json(shown(await channelsOf(projectId), roleAtLeast(project.callerRole, 'ADMIN'))))

export const PUT = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  const parsed = Settings.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message ?? 'Invalid settings')
  const { slackBotToken, slackSigningSecret, discordBotToken, ...settings } = parsed.data
  const data = {
    ...settings,
    ...(slackBotToken ? { slackBotTokenEnc: JWTSecretManager.seal(slackBotToken) } : {}),
    ...(slackSigningSecret ? { slackSigningSecretEnc: JWTSecretManager.seal(slackSigningSecret) } : {}),
    ...(discordBotToken ? { discordBotTokenEnc: JWTSecretManager.seal(discordBotToken) } : {}),
  }

  const before = await channelsOf(projectId)
  const next = { ...before, ...data }
  if (next.slackEnabled && !(next.slackChannelId && next.slackBotTokenEnc && next.slackSigningSecretEnc)) {
    return refuse('Slack needs a channel ID, a bot token and a signing secret before it can be on.')
  }
  if (next.discordEnabled && !(next.discordChannelId && next.discordBotTokenEnc && next.discordPublicKey)) {
    return refuse('Discord needs a channel ID, a bot token and the application’s public key before it can be on.')
  }

  // With both off nobody is told of anything, so what waits when one is turned on again is not news (lib/approvals/channels/alerts.ts).
  const off = !next.slackEnabled && !next.discordEnabled
  const saved = await prisma.projectApprovalChannel.upsert({
    where: { projectId },
    create: { projectId, ...data },
    update: { ...data, ...(off ? { seenFindings: Prisma.DbNull } : {}) },
  })
  const changed = (Object.keys(data) as Array<keyof typeof data>).filter(
    (key) => JSON.stringify(data[key]) !== JSON.stringify(before?.[key] ?? null),
  )
  await prisma.auditLog.create({
    data: {
      projectId,
      userId: user.userId,
      userEmail: user.email,
      action: 'APPROVAL_CHANNELS_UPDATED',
      type: 'project',
      // Which settings, never their values.
      details: JSON.stringify({ changed }),
      timestamp: new Date(),
    },
  }).catch(() => {})
  return NextResponse.json(shown(saved, true))
}, { floor: 'administer' })

export const POST = withProjectAccess(async (req: NextRequest, { projectId }) => {
  const body = (await req.json().catch(() => null)) as { channel?: unknown; action?: unknown } | null
  const row = await channelsOf(projectId)

  if (body?.action === 'send_digest') {
    if (!row || (!row.slackEnabled && !row.discordEnabled)) return refuse('Turn Slack or Discord on and save before sending a digest.')
    return (await sendDigest(row))
      ? NextResponse.json({ ok: true })
      : refuse('No channel took the digest. Send a test card to see why.', NOT_TAKEN)
  }

  const platform = body?.channel
  if (platform !== 'slack' && platform !== 'discord') return refuse('Say which channel to test: "slack" or "discord".')
  const name = PLATFORM_NAME[platform]
  if (!row || !(platform === 'slack' ? row.slackEnabled : row.discordEnabled)) return refuse(`Turn ${name} on and save before sending a test card.`)
  const card = await testCard(projectId)
  const refusal = await postTo(row, platform, card.routing, { slack: () => slackCard(card), discord: () => discordCard(card) })
  return refusal ? refuse(`${name} did not take the card: ${refusal}`, NOT_TAKEN) : NextResponse.json({ ok: true })
}, { floor: 'administer' })
