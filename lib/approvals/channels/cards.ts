/**
 * What a card in Slack or Discord says about a request, before a platform
 * draws it.
 *
 * A card says what the request's row in the Review Queue says, from the same
 * functions (shownRequest, approvalTitle, summariseFinding), and it keeps the
 * queue's rule: a person must be able to read everything an approval runs. So
 * the approve button is offered only where the card shows all of it. The rest
 * are approved in the console, and the card says why: code to read, text
 * Backenly acts on that an agent wrote, a repair an AI wrote, a result shown
 * once, a request longer than a message holds, or a project whose data stays
 * in another region.
 *
 * Such a project's card names the kind of request and nothing in it: its
 * words, its target and its call are kept in its region
 * (lib/mcp/approval-request-bodies.ts), and a chat workspace is outside it.
 *
 * An approve button carries the digest of what its card showed, and approving
 * runs only a request that still matches it (./decide.ts).
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { quotesKeptHere } from '@/lib/data-plane/residency'
import { decisionLabels, summariseFinding } from '@/lib/core/finding-summaries'
import { buildFixAction, hasExecutableFix } from '@/lib/core/fix-actions'
import { isEvolutionApprovalFinding } from '@/lib/core/types'
import type { EvolutionRequestDetails } from '@/lib/evolution-engine/request'
import { shownRequest, parseApprovalCard } from '@/lib/mcp/approval-card'
import { shownDigest } from '@/lib/mcp/approval-request-bodies'
import { approvalTitle } from '@/lib/mcp/approval-title'
import { clip, consoleUrl, oneLine, TEST_CARD_ID, type ApprovalCardView, type NoticeView } from './types'

/** What an agent wrote is its case for the call, not part of it: enough of it to say who it is about. */
const AGENT_WORDS_MAX = 300

const KEPT_IN_REGION = 'This project’s data stays in its own region, so the request is shown only there.'
const HAS_CODE = 'It puts code into production, which is read there first.'
const HAS_GIVEN_TEXT = 'It carries text your agent wrote that Backenly acts on, which is read there first.'
const SHOWN_ONCE = 'Its result can hold a credential, which is shown once, to the person who approves it.'
const WRITTEN_BY_AI = 'Its repair was written by AI for this finding, and is read there before it runs.'
export const TOO_LONG = 'It is too long to show here in full.'

/** What a channel reads of a repair that ran and failed. Its error can quote a row, so it stays in the console. */
const TRIED = 'Backenly tried this repair and could not confirm that it worked. The console says what happened.'

/** Calls whose result is a new credential, shown once to whoever approves the call: a chat message must not hold it. */
const RETURNS_A_CREDENTIAL = /^rotate_|^create_api_key$/

const RESTORES: ReadonlySet<string> = new Set(['revert_schema_change', 'rollback_deploy'])

const rows = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`

/** The same card without its approve button: less of it is shown, and it says where to read the rest. */
export function approvedInConsole(view: ApprovalCardView, why: string): ApprovalCardView {
  return {
    ...view,
    title: clip(view.title, 250),
    text: clip(view.text, 500),
    linesTitle: '',
    lines: [],
    facts: [...view.facts, ...(view.lines.length ? [`${view.lines.length} ${view.lines.length === 1 ? 'step' : 'steps'}`] : [])],
    approve: 'consoleOnly' in view.approve ? view.approve : { consoleOnly: why },
  }
}

/** What a request asks for, in one line. For a project kept in another region, only its kind. */
export function requestTitle(row: { tool: string; target: string; apiKeyId: string | null }, shown: boolean): string {
  if (!shown) return `${row.apiKeyId ? 'An agent' : 'Backenly'} asked to run ${row.tool}`
  return oneLine(RESTORES.has(row.tool) ? row.target : approvalTitle(row.tool, row.target))
}

/** What a finding says, in one line. For a project kept in another region, only that a repair waits. */
export function findingTitle(row: { type: string; details: unknown }, shown: boolean): string {
  if (!shown) return 'A repair is waiting for approval'
  return oneLine(summariseFinding(row.type, (row.details ?? {}) as Record<string, unknown>))
}

async function projectName(projectId: string): Promise<string> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } })
  return project?.name ?? 'your project'
}

/** An agent's parked call, or a restore Backenly asks for. Null when there is no such request. */
export async function agentRequestCard(projectId: string, approvalId: string): Promise<ApprovalCardView | null> {
  const row = await prisma.agentApprovalRequest.findFirst({ where: { id: approvalId, projectId } })
  if (!row) return null
  const restore = RESTORES.has(row.tool)
  const base = {
    projectId,
    projectName: await projectName(projectId),
    kind: 'mcp' as const,
    approvalId,
    routing: { highRisk: !row.reversible },
    dismissLabel: 'Reject',
    url: `${consoleUrl(projectId)}#approval-${approvalId}`,
  }
  const from = row.apiKeyId ? 'From your agent' : 'From Backenly'
  if (!(await quotesKeptHere(projectId))) {
    return {
      ...base,
      title: requestTitle(row, false),
      text: '',
      linesTitle: '',
      lines: [],
      agentWrote: '',
      facts: [from],
      approve: { consoleOnly: KEPT_IN_REGION },
      handover: false,
    }
  }
  const shown = shownRequest({ ...row, card: parseApprovalCard(row.card) }, restore, !row.apiKeyId)
  return {
    ...base,
    title: requestTitle(row, true),
    text: shown.prose,
    linesTitle: shown.lines.length ? (shown.linesTitle ?? 'Approving runs, in order:') : '',
    lines: shown.lines,
    agentWrote: clip(oneLine(shown.agentWords), AGENT_WORDS_MAX),
    facts: [
      from,
      ...(row.rowCount ? [rows(row.rowCount)] : []),
      restore ? 'Current state protected first' : row.reversible ? 'Restore point available' : 'Not auto-reversible',
    ],
    approve: RETURNS_A_CREDENTIAL.test(row.tool)
      ? { consoleOnly: SHOWN_ONCE }
      : shown.given.length > 0
        ? { consoleOnly: HAS_GIVEN_TEXT }
        : (await deploysCode(row))
          ? { consoleOnly: HAS_CODE }
          : { label: restore ? 'Approve restore' : 'Approve & run', digest: shownDigest(row.id, row.tool, row) },
    handover: true,
  }
}

/** Whether approving puts code into production. A request that cannot be read is treated as one that does. */
async function deploysCode(row: { projectId: string; tool: string; toolArgs: unknown }): Promise<boolean> {
  const args = (row.toolArgs ?? {}) as { approvedEndpoints?: unknown }
  if (Array.isArray(args.approvedEndpoints) && args.approvedEndpoints.length > 0) return true
  const { functionCodeOf } = await import('@/lib/mcp/approvals')
  return functionCodeOf(row).then((code) => code.length > 0, () => true)
}

/**
 * The repair a finding's approval would run, as one value: what a card's
 * approve button carries, so a finding whose repair changed after the card was
 * posted is read again before it is approved.
 */
export function repairDigest(finding: { id: string; type: string; details: unknown }): string {
  const fix = buildFixAction(finding.type, (finding.details ?? {}) as Record<string, unknown>)
  return createHash('sha256').update(JSON.stringify([finding.id, finding.type, fix])).digest('hex')
}

/** A finding whose repair waits for a person, and why it waits, as the queue says it. Null when there is no such finding. */
export async function findingCard(projectId: string, findingId: string): Promise<ApprovalCardView | null> {
  const row = await prisma.healthFinding.findFirst({ where: { id: findingId, projectId } })
  if (!row || isEvolutionApprovalFinding(row.type)) return null
  const critical = row.severity === 'critical'
  const base = {
    projectId,
    projectName: await projectName(projectId),
    kind: 'health_finding' as const,
    approvalId: findingId,
    routing: { highRisk: critical, autonomy: true },
    linesTitle: '',
    lines: [],
    agentWrote: '',
    facts: ['From Backenly’s checks', ...(critical ? ['Critical'] : [])],
    url: consoleUrl(projectId),
  }
  const labels = decisionLabels(row.type)
  const dismissLabel = labels?.dismiss ?? 'Dismiss'
  if (!(await quotesKeptHere(projectId))) {
    return { ...base, title: findingTitle(row, false), text: '', dismissLabel, approve: { consoleOnly: KEPT_IN_REGION }, handover: false }
  }
  const details = (row.details ?? {}) as Record<string, unknown>
  const [{ heldBecauseFor }, { liveProposalFor }] = await Promise.all([
    import('@/lib/autonomy/trust-report'),
    import('@/lib/autonomy/ai-proposals'),
  ])
  const held = heldBecauseFor(row.type, row.severity, details)
  return {
    ...base,
    title: findingTitle(row, true),
    text: held.kind === 'escalated' ? TRIED : oneLine(held.text),
    dismissLabel,
    approve: row.type === 'ai_action_pending'
      ? { consoleOnly: SHOWN_ONCE }
      // The queue offers the AI's repair in place of the ordinary one.
      : (await liveProposalFor(projectId, findingId))
        ? { consoleOnly: WRITTEN_BY_AI }
        : hasExecutableFix(row.type, details)
          ? { label: labels?.approve ?? 'Approve & fix', digest: repairDigest(row) }
          : { consoleOnly: 'Backenly has no automatic fix for it, and says there what to do instead.' },
    handover: true,
  }
}

/**
 * A change to the architecture that Backenly prepared. A notice and not a card:
 * consent to one is given in one place, the Autonomy page, by a person signed
 * in to it (tests/core/architecture-consent-is-human.test.ts). Null when there
 * is no such request.
 */
export async function architectureNotice(projectId: string, findingId: string): Promise<NoticeView | null> {
  const row = await prisma.healthFinding.findFirst({ where: { id: findingId, projectId } })
  const ev = ((row?.details ?? {}) as { evolution?: EvolutionRequestDetails }).evolution
  if (!row || !isEvolutionApprovalFinding(row.type) || !ev?.summary) return null
  const shown = await quotesKeptHere(projectId)
  return {
    title: `An architecture change needs approval in ${await projectName(projectId)}`,
    text: shown
      ? [ev.summary.headline, ev.summary.change, ev.summary.reason].filter(Boolean).join('\n')
      : `Backenly prepared a change to how a table is stored. ${KEPT_IN_REGION}`,
    link: { label: 'Review in the console', url: `${consoleUrl(projectId)}#approval-${findingId}` },
  }
}

/** The card "Send test card" posts, to check the connection and its buttons. */
export async function testCard(projectId: string): Promise<ApprovalCardView> {
  return {
    projectId,
    projectName: await projectName(projectId),
    kind: 'mcp',
    approvalId: TEST_CARD_ID,
    routing: {},
    title: 'Test card: nothing is waiting',
    text: 'Sent from Project settings to check this connection. Press a button to check that Backenly hears it and knows who you are. Nothing runs.',
    linesTitle: '',
    lines: [],
    agentWrote: '',
    facts: ['From Backenly'],
    approve: { label: 'Approve & run', digest: TEST_CARD_ID },
    dismissLabel: 'Reject',
    handover: false,
    url: `${consoleUrl(projectId, 'settings')}#approval-channels`,
  }
}
