/**
 * What a pressed button does, once its request is known to come from Slack or
 * Discord and the person who pressed it is known (./identity.ts).
 *
 * It decides what the Review Queue decides, through the same functions, for
 * the people the console's own routes let decide it. An approval runs only
 * what a card posted now would offer to approve and what the pressed card
 * showed: a request that has changed since, or that chat cannot show whole
 * (./cards.ts), is approved in the console.
 */

import { prisma } from '@/lib/db/prisma'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { approveFinding, dismissFinding } from '@/lib/core/finding-approval'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { decideApproval, storableResultSummary } from '@/lib/mcp/approvals'
import { waitingApprovals } from '@/lib/mcp/pending-approvals'
import { agentRequestCard, findingCard } from './cards'
import type { Approver } from './identity'
import { clip, PLATFORM_NAME, TEST_CARD_ID, type ApprovalCardView, type ChannelButtonPayload, type ChatPlatform } from './types'

export interface ChatDecision {
  /** What everyone in the channel reads where the buttons were. Null while the request still waits. */
  outcome: string | null
  /** What only the person who pressed the button reads. */
  privately: string
}

const cardOf = ({ kind, projectId, approvalId }: ChannelButtonPayload): Promise<ApprovalCardView | null> =>
  kind === 'mcp' ? agentRequestCard(projectId, approvalId) : findingCard(projectId, approvalId)

async function isWaiting({ kind, projectId, approvalId: id }: ChannelButtonPayload): Promise<boolean> {
  const waiting =
    kind === 'mcp'
      ? await prisma.agentApprovalRequest.count({ where: { ...waitingApprovals(projectId), id } })
      : await prisma.healthFinding.count({ where: { id, projectId, status: 'pending_approval' } })
  return waiting > 0
}

/** Carry the decision out where the console carries it out. `failed`: it was approved, and did not complete. */
async function carryOut(
  button: ChannelButtonPayload,
  user: { id: string; email: string },
): Promise<{ result: 'done' | 'failed' | 'refused'; said: string }> {
  const { projectId, approvalId } = button
  const approve = button.decision === 'approve'
  if (button.kind === 'mcp') {
    const r = await decideApproval({
      projectId,
      approvalId,
      approverUserId: user.id,
      decision: approve ? 'approve' : 'reject',
      shownDigest: button.digest,
    })
    return { result: r.ok ? 'done' : r.status === 'failed' ? 'failed' : 'refused', said: r.error ?? r.resultSummary ?? '' }
  }
  const { status, body } = approve
    ? await approveFinding({ projectId, findingId: approvalId, user: { userId: user.id, email: user.email } })
    : await dismissFinding({ projectId, findingId: approvalId, userId: user.id })
  return { result: status === 200 ? 'done' : 'refused', said: String(body.error ?? body.message ?? '') }
}

const NOT_WAITING = 'This request is no longer waiting for a decision. The console shows what happened to it.'

export async function decideFromChat(input: {
  platform: ChatPlatform
  /** Who pressed the button, as the platform names them. */
  chatUser: { id: string; name: string }
  /** The Backenly account they are. */
  user: { id: string; email: string }
  button: ChannelButtonPayload
}): Promise<ChatDecision> {
  const { platform, chatUser, user, button } = input
  const approve = button.decision === 'approve'
  const privately = (text: string): ChatDecision => ({ outcome: null, privately: text })

  // The roles of the routes that decide the same things in the console.
  if (button.kind === 'mcp' && !(await canAdministerProject(user.id, button.projectId))) {
    return privately('Only an admin of this project can decide this.')
  }
  if (!(await canWriteProject(user.id, button.projectId))) {
    return privately('Only someone who can change this project can decide this.')
  }
  if (button.approvalId === TEST_CARD_ID) {
    return privately(`This works. Backenly knows you as ${user.email}, and you can approve requests for this project. Nothing ran.`)
  }

  const card = await cardOf(button)
  if (!card || !(await isWaiting(button))) return { outcome: NOT_WAITING, privately: '' }
  if (approve && !('digest' in card.approve && card.approve.digest === button.digest)) {
    return privately('Nothing ran. This request is not what the card showed any more. Read it in the console and decide there.')
  }

  const { result, said } = await withChangeAttribution({ source: 'dashboard', actorUserId: user.id }, () => carryOut(button, user))
  await prisma.auditLog.create({
    data: {
      projectId: button.projectId,
      userId: user.id,
      userEmail: user.email,
      action: 'APPROVAL_DECIDED_FROM_CHAT',
      type: 'mcp',
      details: JSON.stringify({
        platform,
        chatUserId: chatUser.id,
        kind: button.kind,
        approvalId: button.approvalId,
        decision: button.decision,
        result,
      }),
      timestamp: new Date(),
    },
  }).catch(() => {})

  // What ran can quote rows, and can carry a credential: the channel reads
  // only that it ran, and the person who approved it the rest, without secrets.
  const words = clip(storableResultSummary(said), 1500)
  if (result !== 'refused') {
    const by = `by ${chatUser.name}`
    return {
      outcome: !approve
        ? `${button.kind === 'mcp' ? 'Rejected' : 'Dismissed'} ${by}. Nothing ran.`
        : result === 'done'
          ? `Approved ${by}. It ran.`
          : `Approved ${by}. It did not complete: the console says why.`,
      privately: approve ? words : '',
    }
  }
  return (await isWaiting(button)) ? privately(words || 'Nothing was decided. Try again.') : { outcome: NOT_WAITING, privately: words }
}

/**
 * A prompt for the person's own coding agent, to look into a request before
 * anyone decides it. Built when it is asked for, so it says what waits now.
 * Null when there is nothing waiting to hand over.
 */
export async function handoverPrompt(button: ChannelButtonPayload, maxLength: number): Promise<string | null> {
  const card = await cardOf(button)
  if (!card?.handover || !(await isWaiting(button))) return null
  const write = (statements: string[]) => [
    `Backenly is holding this for a person's approval in the project "${card.projectName}":`,
    '',
    card.title,
    ...(card.text ? [card.text] : []),
    ...statements,
    '',
    button.kind === 'mcp'
      ? `Use the Backenly MCP tools to look into it: check_approval with id "${button.approvalId}" says whether it still waits, and read_backend_state shows the tables, access rules and functions as they are now.`
      : 'Use the Backenly MCP tools to look into it: read_backend_state with section "findings" shows the finding, and its other sections the tables, access rules and functions as they are now.',
    'Tell me what approving it would change, what could break, and whether you would approve it. Do not make the change yourself. You cannot approve it: a person does that.',
    `It is in the Review Queue: ${card.url}`,
  ].join('\n')
  const whole = card.lines.length ? write(['', card.linesTitle, ...card.lines]) : write([])
  if (whole.length <= maxLength && !whole.includes('```')) return whole
  const short = write(card.lines.length ? ['', 'What it runs is too long to repeat here. Ask me for it: I can read it in the Review Queue.'] : [])
  return short.includes('```') ? null : clip(short, maxLength)
}

/** How a platform is told what a pressed button led to, after the press itself was acknowledged. */
export interface PressAnswers {
  /** Redraw the card for everyone in the channel, with the outcome where its buttons were. */
  redraw: (outcome: string) => Promise<void>
  /** Say something only the person who pressed the button sees, with a prompt to copy when there is one. */
  tell: (text: string, prompt?: string) => Promise<void>
}

/** After this long without an answer, the person who pressed is told it was heard: neither platform shows that. */
const SAY_IT_WAS_HEARD_MS = 3000

/** Do what a pressed button asks for, and answer on its platform. Never throws. */
export async function answerPress(
  press: {
    platform: ChatPlatform
    chatUser: { id: string; name: string }
    button: ChannelButtonPayload
    /** Finds the Backenly account of the person who pressed it. */
    approver: () => Promise<Approver>
    /** The most a prompt may hold and still be one message there. */
    promptMax: number
  },
  { redraw, tell }: PressAnswers,
): Promise<void> {
  const { platform, chatUser, button } = press
  const heard = setTimeout(() => void tell('Working on it. The answer comes here.').catch(() => {}), SAY_IT_WAS_HEARD_MS)
  try {
    if (button.decision === 'handover') {
      const prompt = await handoverPrompt(button, press.promptMax)
      return prompt
        ? await tell('Paste this into your coding agent:', prompt)
        : await tell('There is nothing to hand over: this request is no longer waiting.')
    }
    const who = await press.approver()
    if (who.ok === false) return await tell(`Nothing was decided. ${who.reason}`)
    const { outcome, privately } = await decideFromChat({ platform, chatUser, user: who.user, button })
    clearTimeout(heard)
    if (outcome) await redraw(outcome)
    if (privately) await tell(privately)
  } catch (err) {
    console.error(`[approval-channels] a ${PLATFORM_NAME[platform]} button was not answered:`, err instanceof Error ? err.message : err)
    await tell('Something went wrong. The console shows whether this request is still waiting.').catch(() => {})
  } finally {
    clearTimeout(heard)
  }
}
