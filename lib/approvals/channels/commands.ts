/**
 * What /backenly answers in Slack and Discord, for the projects a channel is
 * set up for: what waits for a person, how the project stands, what changed
 * and its preview branches. It reads, and never decides: approving is a button
 * on a card, and merging a branch is done in the console.
 *
 * Everyone in the channel may ask, as everyone in it reads the cards. A project
 * kept in another region answers with counts and links only (./cards.ts).
 */

import { prisma } from '@/lib/db/prisma'
import { listChanges, type ChangeSummary } from '@/lib/changes/history'
import { isEvolutionApprovalFinding } from '@/lib/core/types'
import { quotesKeptHere } from '@/lib/data-plane/residency'
import { countPendingAgentApprovals, waitingApprovals } from '@/lib/mcp/pending-approvals'
import { findingTitle, requestTitle } from './cards'
import { consoleUrl, type CommandReply } from './types'

type Section = CommandReply['sections'][number]
type Answer = (project: { id: string; name: string }) => Promise<Section>

/** How many of a list a chat message shows. The rest are a link away. */
const SHOWN = 5
/** How many projects one channel's answer covers: a message holds only so much. */
const PROJECTS = 5

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

const waitingFindings = (projectId: string) => ({ projectId, status: 'pending_approval' })

/** How many decisions wait for a person, in both queues. */
export async function countWaiting(projectId: string): Promise<number> {
  const [requests, findings] = await Promise.all([
    countPendingAgentApprovals(projectId),
    prisma.healthFinding.count({ where: waitingFindings(projectId) }),
  ])
  return requests + findings
}

const pending: Answer = async ({ id: projectId, name }) => {
  const [shown, total, requests, findings] = await Promise.all([
    quotesKeptHere(projectId),
    countWaiting(projectId),
    prisma.agentApprovalRequest.findMany({
      where: waitingApprovals(projectId),
      orderBy: { createdAt: 'desc' },
      take: SHOWN,
      select: { id: true, tool: true, target: true, apiKeyId: true, createdAt: true },
    }),
    prisma.healthFinding.findMany({
      where: waitingFindings(projectId),
      orderBy: { detectedAt: 'desc' },
      take: SHOWN,
      select: { id: true, type: true, details: true, detectedAt: true },
    }),
  ])
  const lines = [
    ...requests.map((r) => ({
      at: r.createdAt,
      text: requestTitle(r, shown),
      url: `${consoleUrl(projectId)}#approval-${r.id}`,
      ...(shown ? { handover: { projectId, kind: 'mcp' as const, approvalId: r.id, decision: 'handover' as const } } : {}),
    })),
    ...findings.map((f) => ({
      at: f.detectedAt,
      text: findingTitle(f, shown),
      url: consoleUrl(projectId),
      ...(shown && !isEvolutionApprovalFinding(f.type)
        ? { handover: { projectId, kind: 'health_finding' as const, approvalId: f.id, decision: 'handover' as const } }
        : {}),
    })),
  ]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, SHOWN)
    .map(({ at: _at, ...line }) => line)
  return {
    heading: total === 0 ? `${name}: nothing is waiting for approval` : `${name}: ${total.toLocaleString('en-US')} waiting for approval`,
    lines,
    ...(total > lines.length ? { more: { text: `${total - lines.length} more in the Review Queue`, url: consoleUrl(projectId) } } : {}),
  }
}

const status: Answer = async ({ id: projectId, name }) => {
  const [waiting, open, live, branches] = await Promise.all([
    countWaiting(projectId),
    prisma.healthFinding.count({ where: { projectId, status: 'open' } }),
    prisma.deployment.findFirst({
      where: { projectId, environment: 'live', status: 'live', version: { not: null } },
      orderBy: { version: 'desc' },
      select: { version: true, createdAt: true },
    }),
    prisma.workspaceBranch.count({ where: { projectId, status: 'active' } }),
  ])
  return {
    heading: name,
    lines: [
      { text: waiting ? `${waiting.toLocaleString('en-US')} waiting for approval` : 'Nothing is waiting for approval', url: consoleUrl(projectId) },
      { text: open ? plural(open, 'open finding') : 'No open findings', url: consoleUrl(projectId) },
      { text: live ? `Version ${live.version} is live, published ${live.createdAt.toISOString().slice(0, 10)}` : 'Not published yet', url: consoleUrl(projectId, 'deploy') },
      { text: branches ? plural(branches, 'preview branch', 'preview branches') : 'No preview branches', url: consoleUrl(projectId, 'branches') },
    ],
  }
}

/** Who made a change, without their name: History names people by their email when they gave no name. */
const MADE_BY: Record<ChangeSummary['actor']['type'], string> = { agent: 'an agent', person: 'a person', system: 'Backenly' }

/** What became of a change, where it is not simply in place. */
const BECAME: Partial<Record<ChangeSummary['outcome']['state'], string>> = {
  recovered: ', rolled back',
  restored: ', rolled back',
  awaiting_approval: ', a rollback is waiting for approval',
  needs_attention: ', needs attention',
}

const history: Answer = async ({ id: projectId, name }) => {
  const all = { text: 'All changes', url: consoleUrl(projectId, 'changes') }
  if (!(await quotesKeptHere(projectId))) {
    return { heading: `${name}: its data stays in its own region, so its changes are shown only in the console`, lines: [], more: all }
  }
  const { changes, nextBeforeSeq } = await listChanges(projectId, { limit: SHOWN })
  return {
    heading: changes.length ? `${name}: latest changes` : `${name}: no changes yet`,
    lines: changes.map((c) => ({
      text: `#${c.seq} ${c.summary} (${MADE_BY[c.actor.type]}, ${c.createdAt.slice(0, 10)}${BECAME[c.outcome.state] ?? ''})`,
      url: `${consoleUrl(projectId, 'changes')}?change=${encodeURIComponent(c.id)}`,
    })),
    ...(nextBeforeSeq !== null ? { more: all } : {}),
  }
}

const branches: Answer = async ({ id: projectId, name }) => {
  const url = consoleUrl(projectId, 'branches')
  const where = { projectId, status: 'active' }
  const [shown, total, rows] = await Promise.all([
    quotesKeptHere(projectId),
    prisma.workspaceBranch.count({ where }),
    prisma.workspaceBranch.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: SHOWN,
      select: { name: true, _count: { select: { migrations: true, steps: true } } },
    }),
  ])
  const lines = shown ? rows.map((b) => ({ text: `${b.name}: ${plural(b._count.migrations + b._count.steps, 'change')}`, url })) : []
  return {
    heading: total === 0 ? `${name}: no preview branches` : `${name}: ${plural(total, 'preview branch', 'preview branches')}`,
    lines,
    ...(total > lines.length ? { more: { text: 'All branches', url } } : {}),
  }
}

const COMMANDS = new Map<string, Answer>([['pending', pending], ['status', status], ['history', history], ['branches', branches]])

const HELP: CommandReply = {
  sections: [{
    heading: 'What you can ask',
    lines: [
      { text: '/backenly pending: what is waiting for approval' },
      { text: '/backenly status: approvals, findings, the live version and branches, counted' },
      { text: '/backenly history: the latest changes' },
      { text: '/backenly branches: preview branches' },
    ],
  }],
}

/** Answer a command for the projects its channel is set up for. `typed` is what follows /backenly. */
export async function answerCommand(typed: string, projectIds: string[]): Promise<CommandReply> {
  const answer = COMMANDS.get(typed.trim().split(/\s+/)[0].toLowerCase() || 'pending')
  if (!answer) return HELP
  const projects = await prisma.project.findMany({
    where: { id: { in: projectIds }, deletedAt: null },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  })
  const sections = await Promise.all(projects.slice(0, PROJECTS).map(answer))
  const left = projects.length - sections.length
  return { sections: left > 0 ? [...sections, { heading: `${plural(left, 'more project')} on this channel. Open the console to see all of them.`, lines: [] }] : sections }
}
