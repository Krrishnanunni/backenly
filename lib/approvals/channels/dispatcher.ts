/**
 * A project's Slack and Discord channels: its settings, the secrets in them,
 * and which channel a message goes to.
 */

import type { ProjectApprovalChannel } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { JWTSecretManager } from '@/lib/services/jwtSecretManager'
import { postDiscord, type DiscordMessage } from './discord'
import { postSlack, type SlackMessage } from './slack'
import type { ChatPlatform, Routing } from './types'

/** Whether a read failed because this database does not have the table yet: then no project has channels. */
export function isMissingTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string } } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01'
}

/** A project's channel settings, or null when it has none. */
export async function channelsOf(projectId: string): Promise<ProjectApprovalChannel | null> {
  return prisma.projectApprovalChannel.findUnique({ where: { projectId } }).catch((err) => {
    if (isMissingTable(err)) return null
    throw err
  })
}

/** A stored secret, or null when there is none or this server's master key did not seal it. */
export function openSecret(sealed: string | null): string | null {
  if (!sealed) return null
  try {
    return JWTSecretManager.open(sealed)
  } catch {
    return null
  }
}

/** Where a message goes on a platform: the channel set for its kind, or the main one. Null when there is none. */
export function channelFor(row: ProjectApprovalChannel, platform: ChatPlatform, routing: Routing): string | null {
  const [main, highRisk, autonomy] =
    platform === 'slack'
      ? [row.slackChannelId, row.slackHighRiskChannelId, row.slackAutonomyChannelId]
      : [row.discordChannelId, row.discordHighRiskChannelId, row.discordAutonomyChannelId]
  return (routing.highRisk && highRisk) || (routing.autonomy && autonomy) || main
}

/** A message as each platform draws it. */
export interface ChannelMessage {
  slack: () => SlackMessage
  discord: () => DiscordMessage
}

/** Post to one platform. Returns why it was not posted, or null. */
export async function postTo(
  row: ProjectApprovalChannel,
  platform: ChatPlatform,
  routing: Routing,
  message: ChannelMessage,
): Promise<string | null> {
  const channelId = channelFor(row, platform, routing)
  if (!channelId) return 'No channel is set.'
  const token = openSecret(platform === 'slack' ? row.slackBotTokenEnc : row.discordBotTokenEnc)
  if (!token) return 'The bot token is missing or can no longer be read. Save it again.'
  try {
    return platform === 'slack'
      ? await postSlack(token, channelId, message.slack())
      : await postDiscord(token, channelId, message.discord())
  } catch (err) {
    return err instanceof Error ? err.message : 'It could not be reached.'
  }
}

/**
 * Post to every platform the project has on, and log why one did not take it.
 * Returns whether it reached any. `told` holds the channels a message has
 * already reached, for one that several projects would post to the same channel.
 */
export async function postToChannels(
  row: ProjectApprovalChannel,
  routing: Routing,
  message: ChannelMessage,
  told: Set<string> = new Set(),
): Promise<boolean> {
  const platforms = (['slack', 'discord'] as const).filter((p) => (p === 'slack' ? row.slackEnabled : row.discordEnabled))
  const reached = await Promise.all(platforms.map(async (platform) => {
    const channel = `${platform}:${channelFor(row, platform, routing)}`
    if (told.has(channel)) return true
    const refusal = await postTo(row, platform, routing, message)
    if (refusal) console.warn(`[approval-channels] ${platform} did not take a message for project ${row.projectId}: ${refusal}`)
    else told.add(channel)
    return refusal === null
  }))
  return reached.includes(true)
}
