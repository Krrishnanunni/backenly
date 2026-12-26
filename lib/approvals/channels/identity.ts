/**
 * Whose decision a pressed button is: the Backenly account of the person Slack
 * or Discord says pressed it. A button proves nothing by itself, since anyone
 * in the channel can press it; what that account may decide is checked after
 * this (./decide.ts).
 */

import { prisma } from '@/lib/db/prisma'
import { safeFetch } from '@/lib/security/outbound-guard'

export type Approver = { ok: true; user: { id: string; email: string } } | { ok: false; reason: string }

/** The active Backenly account with this email, or `otherwise`. */
async function accountWith(email: string, otherwise: string): Promise<Approver> {
  const user = await prisma.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: { id: true, email: true, deletedAt: true, suspendedAt: true },
  })
  if (!user || user.deletedAt || user.suspendedAt) return { ok: false, reason: otherwise }
  return { ok: true, user: { id: user.id, email: user.email } }
}

/** The part of Slack's user object this reads (users.info). */
interface SlackUser {
  team_id?: string
  deleted?: boolean
  is_bot?: boolean
  is_stranger?: boolean
  is_email_confirmed?: boolean
  enterprise_user?: { teams?: string[] }
  profile?: { email?: string }
}

/**
 * By the email Slack holds for them, as far as this workspace vouches for it:
 * someone in the channel through Slack Connect belongs to another workspace,
 * whose admins choose what its members' emails say, so they decide nothing.
 */
export async function slackApprover(botToken: string, slackUserId: string, teamId: string | undefined): Promise<Approver> {
  if (!teamId) {
    return { ok: false, reason: 'Slack did not say which workspace this app is installed in. Install it in one workspace, not in the whole organization.' }
  }
  const res = await safeFetch(`https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`, {
    headers: { Authorization: `Bearer ${botToken}` },
  }).catch(() => null)
  const data = (res?.ok ? await res.json().catch(() => ({})) : {}) as { ok?: boolean; error?: string; user?: SlackUser }
  if (!data.ok || !data.user) {
    return {
      ok: false,
      reason: data.error === 'missing_scope'
        ? 'The Slack app may not read who you are. Give it the users:read and users:read.email scopes, then install it again.'
        : 'Slack did not say who you are. Try again.',
    }
  }
  const u = data.user
  const memberHere = u.team_id === teamId || (u.enterprise_user?.teams ?? []).includes(teamId)
  if (!memberHere || u.is_stranger || u.is_bot || u.deleted) {
    return { ok: false, reason: 'Only members of this Slack workspace can decide this here.' }
  }
  const email = u.profile?.email
  if (!email) {
    return { ok: false, reason: 'Slack did not share your email with the app. Give it the users:read.email scope, then install it again.' }
  }
  if (u.is_email_confirmed === false) return { ok: false, reason: 'Confirm your email in Slack first.' }
  return accountWith(email, `No active Backenly account uses ${email}, the email Slack has for you.`)
}

/**
 * By the project's own list of who is who. Discord tells an app no email, so a
 * project admin says in Project settings which account each Discord user is.
 */
export async function discordApprover(userMap: unknown, discordUserId: string): Promise<Approver> {
  const map = (userMap && typeof userMap === 'object' ? userMap : {}) as Record<string, unknown>
  const email = Object.prototype.hasOwnProperty.call(map, discordUserId) ? map[discordUserId] : undefined
  if (typeof email !== 'string') {
    return {
      ok: false,
      reason: `Backenly does not know your Discord account yet. A project admin can add your Discord user ID (${discordUserId}) in Project settings, under Approval channels.`,
    }
  }
  return accountWith(email, `No active Backenly account uses ${email}, the email this project has for your Discord account.`)
}
