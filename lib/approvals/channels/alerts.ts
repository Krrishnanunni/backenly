/**
 * What is posted to a project's channels when something happens: a request
 * that waits for a person, a deploy, a quota nearly or fully used, and the
 * daily or weekly digest.
 *
 * What happened never waits for a chat platform and never fails with one: no
 * announcement throws. Only the scheduler's two passes do, for it to log.
 */

import { Prisma, type ProjectApprovalChannel } from '@prisma/client'
import { isEvolutionApprovalFinding } from '@/lib/core/types'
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

const CHANNEL_ON = { OR: [{ slackEnabled: true }, { discordEnabled: true }] }
/** A finding nobody has settled yet. */
const UNRESOLVED = { in: ['open', 'pending_approval'] }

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
        ...CHANNEL_ON,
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

// ── Repairs ──────────────────────────────────────────────────────────────────

/** How many repairs of one project get a card in one pass. One message counts the rest. */
const CARDS_AT_ONCE = 5

/**
 * Post a card for each repair that has started to wait for a person. Run every
 * minute by the home region's scheduler (lib/services/cron-runner.ts), over
 * what waits and not from where a repair is held: the repair loop, the
 * observer, an import and an AI's proposal each hold them, and one that forgot
 * to say so would be a repair no channel hears of.
 *
 * A project's row keeps the findings a pass has seen until they are settled, so
 * one the loop tries again, and that waits again, is not posted twice. What
 * waited before the project's channels were on is noted there, and not posted.
 */
export async function announceWaitingRepairs(): Promise<void> {
  const rows = await prisma.projectApprovalChannel.findMany({ where: { ...CHANNEL_ON, project: { deletedAt: null } } }).catch((err) => {
    if (isMissingTable(err)) return []
    throw err
  })
  if (rows.length === 0) return
  const waiting = await prisma.healthFinding.findMany({
    where: { projectId: { in: rows.map((row) => row.projectId) }, status: 'pending_approval' },
    orderBy: { detectedAt: 'asc' },
    select: { id: true, projectId: true, type: true, severity: true },
  })
  const news = rows.flatMap((row) => {
    const seen = row.seenFindings as string[] | null
    const unseen = waiting.filter((f) => f.projectId === row.projectId && !isEvolutionApprovalFinding(f.type) && !seen?.includes(f.id))
    return seen && unseen.length === 0 ? [] : [{ row, seen, unseen }]
  })
  // A few projects at a time: the rest are still news a minute later.
  await Promise.all(news.slice(0, 10).map(async ({ row, seen, unseen }) => {
    const kept = seen?.length ? await prisma.healthFinding.findMany({ where: { id: { in: seen }, status: UNRESOLVED }, select: { id: true } }) : []
    // Claimed before anything is posted, so two schedulers never both post it.
    const claim = await prisma.projectApprovalChannel.updateMany({
      where: { id: row.id, seenFindings: { equals: seen ?? Prisma.DbNull } },
      data: { seenFindings: [...kept, ...unseen].map((f) => f.id) },
    })
    if (claim.count !== 1 || !seen) return
    const { projectId } = row
    const first = [...unseen.filter((f) => f.severity === 'critical'), ...unseen.filter((f) => f.severity !== 'critical')]
    for (const { id } of first.slice(0, CARDS_AT_ONCE)) await announce(projectId, async () => card(await findingCard(projectId, id)))
    const left = unseen.length - CARDS_AT_ONCE
    if (left > 0) await announce(projectId, () => moreWaiting(projectId, left))
  }))
}

async function moreWaiting(projectId: string, count: number): Promise<Post | null> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } })
  return project && notice({
    title: `${project.name}: ${count.toLocaleString('en-US')} more ${count === 1 ? 'repair is' : 'repairs are'} waiting for approval`,
    text: '',
    link: { label: 'Open the Review Queue', url: consoleUrl(projectId) },
  }, { autonomy: true })
}

// ── Digest ───────────────────────────────────────────────────────────────────

/** What happened in a project over its digest's period, and how it stands now. Counts only. */
async function digestNotice(projectId: string, daily: boolean, now: Date): Promise<NoticeView | null> {
  const createdAt = { gte: new Date(now.getTime() - (daily ? 1 : 7) * DAY_MS) }
  const critical = { projectId, severity: 'critical' }
  const [project, changes, versions, waiting, findings, criticalNow, lastCritical, branches] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { name: true } }),
    // The changes the History page lists (lib/changes/history.ts, listChanges).
    prisma.backendChange.count({
      where: { projectId, createdAt, kind: { in: ['change', 'snapshot_restore', 'tenancy_migration'] }, status: { not: 'failed' } },
    }),
    prisma.deployment.count({ where: { projectId, createdAt, environment: 'live', status: 'live', version: { not: null } } }),
    countWaiting(projectId),
    prisma.healthFinding.count({ where: { projectId, status: 'open' } }),
    prisma.healthFinding.count({ where: { ...critical, status: UNRESOLVED } }),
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
        CHANNEL_ON,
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
