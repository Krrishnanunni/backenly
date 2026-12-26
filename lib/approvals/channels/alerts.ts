/**
 * What is posted to a project's channels when something happens: a request
 * that waits for a person, a deploy, a quota nearly or fully used, and the
 * daily or weekly digest.
 *
 * The work that calls these never waits for a chat platform and never fails
 * with one: nothing here throws.
 */

import type { ProjectApprovalChannel } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { quotesKeptHere } from '@/lib/data-plane/residency'
import { liveAccountProjectsWhere } from '@/lib/usage/account'
import { agentRequestCard, architectureNotice, findingCard } from './cards'
import { countWaiting } from './commands'
import { discordCard, discordNotice } from './discord'
import { channelsOf, isMissingTable, postToChannels, type ChannelMessage } from './dispatcher'
import { slackCard, slackNotice } from './slack'
import { appUrl, consoleUrl, type ApprovalCardView, type NoticeView, type Routing } from './types'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

type Post = [Routing, ChannelMessage]

const card = (view: ApprovalCardView | null): Post | null =>
  view && [view.routing, { slack: () => slackCard(view), discord: () => discordCard(view) }]

const notice = (view: NoticeView | null, routing: Routing = {}): Post | null =>
  view && [routing, { slack: () => slackNotice(view), discord: () => discordNotice(view) }]

/** Write a message for a project with channels, and post it. Projects without any cost one read. */
async function announce(projectId: string, write: (row: ProjectApprovalChannel) => Promise<Post | null>): Promise<void> {
  try {
    const row = await channelsOf(projectId)
    if (!row || (!row.slackEnabled && !row.discordEnabled)) return
    const post = await write(row)
    if (post) await postToChannels(row, ...post)
  } catch (err) {
    console.warn(`[approval-channels] nothing posted for project ${projectId}:`, err instanceof Error ? err.message : err)
  }
}

/** A call an agent, or Backenly, asked to run (lib/mcp/approvals.ts). */
export const announceAgentRequest = (projectId: string, approvalId: string) =>
  announce(projectId, async () => card(await agentRequestCard(projectId, approvalId)))

/** A finding whose repair waits for a person, and why it was held (lib/core/auto-fix-engine.ts). */
export const announceFinding = (projectId: string, findingId: string, reason: string) =>
  announce(projectId, async () => card(await findingCard(projectId, findingId, reason)))

/** A change to the architecture that waits for consent (lib/evolution-engine/request.ts). */
export const announceArchitecture = (projectId: string, findingId: string) =>
  announce(projectId, async () => notice(await architectureNotice(projectId, findingId), { autonomy: true }))

/** A version that went live (lib/deployment/go-live.ts), when the project asks to hear of them. */
export const announceDeploy = (projectId: string, version: number) =>
  announce(projectId, async (row) => (row.alertDeploys ? notice(await deployNotice(projectId, version)) : null))

async function deployNotice(projectId: string, version: number): Promise<NoticeView | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      name: true,
      deployments: { where: { environment: 'live', version }, orderBy: { createdAt: 'desc' }, take: 1, select: { changeSummary: true } },
    },
  })
  if (!project) return null
  // The summary names tables, which stay out of chat for a project kept in another region (./cards.ts).
  const summary = (await quotesKeptHere(projectId)) ? project.deployments[0]?.changeSummary : null
  return {
    title: `${project.name}: version ${version} is live`,
    text: summary ?? '',
    link: { label: 'Open deploys', url: consoleUrl(projectId, 'deploy') },
  }
}

/**
 * A quota the account reached 80% or 100% of (lib/usage/alerts.ts). Quotas are
 * the account's, shared by its projects: each channel is told once, however
 * many of the projects post to it.
 */
export async function announceUsage(
  billingAccountId: string,
  quota: { resource: string; level: string; used: string; limit: string },
): Promise<void> {
  try {
    const rows = await prisma.projectApprovalChannel.findMany({
      where: {
        alertQuotaWarnings: true,
        OR: [{ slackEnabled: true }, { discordEnabled: true }],
        project: liveAccountProjectsWhere(billingAccountId),
      },
    })
    const told = new Set<string>()
    for (const row of rows) {
      const [routing, message] = notice(
        {
          title: quota.level === '80' ? `80% of the ${quota.resource} quota is used` : `The ${quota.resource} quota is used up`,
          text: `${quota.used} of ${quota.limit} this month, across every project on the account.`,
          link: { label: 'View usage', url: appUrl('usage') },
        },
        { autonomy: true },
      )!
      await postToChannels(row, routing, message, told)
    }
  } catch (err) {
    if (!isMissingTable(err)) console.warn('[approval-channels] no quota message posted:', err instanceof Error ? err.message : err)
  }
}

// ── Digest ───────────────────────────────────────────────────────────────────

/** What happened in a project over its digest's period, and how it stands now. Counts only. */
async function digestNotice(projectId: string, daily: boolean, now: Date): Promise<NoticeView | null> {
  const createdAt = { gte: new Date(now.getTime() - (daily ? 1 : 7) * DAY_MS) }
  const critical = { projectId, severity: 'critical' }
  const unresolved = { in: ['open', 'pending_approval'] }
  const [project, changes, versions, waiting, findings, criticalNow, lastCritical, branches] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    // The changes the History page lists (lib/changes/history.ts, listChanges).
    prisma.backendChange.count({
      where: { projectId, createdAt, kind: { in: ['change', 'snapshot_restore', 'tenancy_migration'] }, status: { not: 'failed' } },
    }),
    prisma.deployment.count({ where: { projectId, createdAt, environment: 'live', status: 'live', version: { not: null } } }),
    countWaiting(projectId),
    prisma.healthFinding.count({ where: { projectId, status: 'open' } }),
    prisma.healthFinding.count({ where: { ...critical, status: unresolved } }),
    prisma.healthFinding.findFirst({ where: critical, orderBy: { detectedAt: 'desc' }, select: { detectedAt: true } }),
    prisma.workspaceBranch.count({ where: { projectId, status: 'active' } }),
  ])
  if (!project) return null
  const days = lastCritical ? Math.floor((now.getTime() - lastCritical.detectedAt.getTime()) / DAY_MS) : 0
  return {
    title: `${project.name}: ${daily ? 'daily' : 'weekly'} digest`,
    text: daily ? 'The last 24 hours.' : 'The last 7 days.',
    facts: [
      { label: 'Changes', value: String(changes) },
      { label: 'Versions published', value: String(versions) },
      { label: 'Waiting for approval', value: String(waiting) },
      { label: 'Open findings', value: String(findings) },
      { label: 'Preview branches', value: String(branches) },
      {
        label: 'Last critical finding',
        value: criticalNow ? 'open now' : !lastCritical ? 'none on record' : days === 0 ? 'today' : `${days} ${days === 1 ? 'day' : 'days'} ago`,
      },
    ],
    link: { label: 'Open console', url: consoleUrl(projectId) },
  }
}

/** Post a project's digest now. Returns whether it reached a channel. */
export async function sendDigest(row: ProjectApprovalChannel, now: Date = new Date()): Promise<boolean> {
  const post = notice(await digestNotice(row.projectId, row.digestFrequency === 'daily', now))
  if (!post || !(await postToChannels(row, ...post))) return false
  await prisma.projectApprovalChannel.update({ where: { id: row.id }, data: { lastDigestSentAt: now } })
  return true
}

/**
 * Post the digests that are due: a day or a week after the last. Run every
 * minute by the home region's scheduler (lib/services/cron-runner.ts). Each is
 * claimed before it is sent, so two schedulers never both post it, and one no
 * channel took is tried again after an hour. A few at a time: the rest are
 * still due a minute later.
 */
export async function runDueDigests(now: Date = new Date()): Promise<number> {
  const before = (ms: number) => ({ lte: new Date(now.getTime() - ms) })
  const due = await prisma.projectApprovalChannel.findMany({
    where: {
      digestEnabled: true,
      project: { deletedAt: null },
      AND: [
        { OR: [{ slackEnabled: true }, { discordEnabled: true }] },
        { OR: [{ digestTriedAt: null }, { digestTriedAt: before(HOUR_MS) }] },
        {
          OR: [
            { lastDigestSentAt: null },
            { digestFrequency: 'daily', lastDigestSentAt: before(DAY_MS) },
            { lastDigestSentAt: before(7 * DAY_MS) },
          ],
        },
      ],
    },
    orderBy: { digestTriedAt: { sort: 'asc', nulls: 'first' } },
    take: 10,
  }).catch((err) => {
    if (isMissingTable(err)) return []
    throw err
  })
  const sent = await Promise.all(due.map(async (row) => {
    const claim = await prisma.projectApprovalChannel.updateMany({
      where: { id: row.id, digestTriedAt: row.digestTriedAt },
      data: { digestTriedAt: now },
    })
    return claim.count === 1 && sendDigest(row, now).catch(() => false)
  }))
  return sent.filter(Boolean).length
}
