/**
 * A DECISION MADE IN SLACK OR DISCORD IS THE ONE THE CONSOLE MAKES
 * ================================================================
 * A card asks for a decision that changes production, in a room Backenly does
 * not control, over two public addresses. So, on a real provisioned project:
 *
 *   - a card carries an approve button only where it shows what approving runs,
 *     and approving runs the request that card showed or nothing;
 *   - the person is their Backenly account, held to the role the console asks
 *     of them, whichever workspace says who they are;
 *   - a request signed by anyone but the project's own app is refused, and an
 *     app speaks only for the projects it was set up for;
 *   - a decision leaves the records the console's leaves;
 *   - a project kept in another region says nothing of its data in chat.
 *
 * Real database, accounts, roles, signatures, approvals and routes. Stood in
 * for: Slack's and Discord's own servers, Next's `after`, which only runs
 * inside a server, and the session cookie, which jest cannot send.
 */

import '../helpers/real-web-standard'

interface Sent { url: string; body: any }
/** What was sent to the chat platforms. */
const mockSent: Sent[] = []
/** What Slack says about the people in its workspace, by their Slack ID. */
const mockSlackUsers = new Map<string, Record<string, unknown>>()
/** Whether the platforms refuse every message. */
let mockRefusing = false
jest.mock('@/lib/security/outbound-guard', () => ({
  ...jest.requireActual('@/lib/security/outbound-guard'),
  safeFetch: async (url: string, options: { body?: string } = {}) => {
    const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body })
    if (url.startsWith('https://slack.com/api/users.info?user=')) {
      const user = mockSlackUsers.get(url.split('=')[1])
      return answer(user ? { ok: true, user } : { ok: false, error: 'user_not_found' })
    }
    if (!/^https:\/\/(slack\.com|hooks\.slack\.com|discord\.com)\//.test(url)) throw new Error(`Not a chat platform: ${url}`)
    mockSent.push({ url, body: JSON.parse(options.body ?? 'null') })
    if (mockRefusing) return url.includes('discord') ? answer({ message: 'Unknown Channel' }, 404) : answer({ ok: false, error: 'channel_not_found' })
    return answer({ ok: true })
  },
}))

/** Work a route left for after its answer. */
const mockAfter: Array<Promise<unknown>> = []
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (work: () => Promise<unknown>) => void mockAfter.push(work()),
}))

/** Who is signed in to the console. What they may do is decided by the real check. */
let mockSignedIn = { userId: '', email: '' }
jest.mock('@/lib/auth/server', () => ({
  ...jest.requireActual('@/lib/auth/server'),
  requireProjectAccess: async (request: Request) => {
    const { verifyProjectAccess } = jest.requireActual('@/lib/auth/project-access')
    const projectId = new URL(request.url).pathname.split('/')[3]
    return { user: { ...mockSignedIn, role: 'user' }, project: await verifyProjectAccess(projectId, mockSignedIn.userId), projectId }
  },
}))

// Roles are the organization's. The public tree has one operator and no
// organizations, so without the Cloud overlay its rule is read here.
jest.mock('@cloud/project-access', () => {
  try {
    return jest.requireActual('@/lib/cloud/project-access')
  } catch {
    return {
      organizationRoleForProject: async (_projectId: string, orgId: string | null, userId: string) => {
        if (!orgId) return null
        const { prisma: db } = jest.requireActual('@/lib/db')
        const member = await db.organizationMember.findUnique({ where: { orgId_userId: { orgId, userId } }, select: { role: true } })
        return member?.role ?? null
      },
      organizationProjectClauses: async (userId: string) => [{ organization: { members: { some: { userId } } } }],
    }
  }
})
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})
jest.mock('@/lib/postgrest/registration', () => ({
  ...jest.requireActual('@/lib/postgrest/registration'),
  registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
  ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
  unregisterSchema: async () => {},
}))

import { createHmac, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { POST as slackEndpoint } from '@/app/api/integrations/approvals/slack/route'
import { POST as discordEndpoint } from '@/app/api/integrations/approvals/discord/[projectId]/route'
import { GET as readSettings, POST as postSettings, PUT as saveSettings } from '@/app/api/projects/[id]/approval-channels/route'
import { announceAgentRequest, announceArchitecture, announceDeploy, announceUsage, announceWaitingRepairs, runDueDigests } from '@/lib/approvals/channels/alerts'
import { encodeDiscordCustomId } from '@/lib/approvals/channels/discord'
import type { ChannelButtonPayload } from '@/lib/approvals/channels/types'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { withChangeAttribution } from '@/lib/changes/attribution'
import { applyMigrationToMain } from '@/lib/mcp/apply-migration'
import { shownDigest } from '@/lib/mcp/approval-request-bodies'
import { createApprovalRequest, listApprovals } from '@/lib/mcp/approvals'
import { createProvisionedProject } from '@/lib/projects/provision'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const run = randomUUID().slice(0, 8)

const TEAM = 'T0BACKENLY'
const SLACK_CHANNEL = 'C0APPROVALS'
const SLACK_TOKEN = `xoxb-${run}-a-bot-token`
const SLACK_SECRET = `${run}-a-signing-secret`
const DISCORD_CHANNEL = `1${Date.now()}00001`
const DISCORD_TOKEN = `${run}.a-discord.bot-token`
const discordKeys = generateKeyPairSync('ed25519')
const publicKeyHex = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
const DISCORD_ADMIN = '900000000000000001'

type Person = { id: string; email: string }
let owner: Person, admin: Person, developer: Person, viewer: Person, outsider: Person
let orgId: string, projectId: string, schema: string, otherOrgId: string, otherProjectId: string
const env = { BACKENLY_EDITION: process.env.BACKENLY_EDITION, ENGINE_MODE: process.env.ENGINE_MODE }

async function person(name: string): Promise<Person> {
  const email = `${name}-${run}@example.test`
  mockSlackUsers.set(`U0${name.toUpperCase()}`, { team_id: TEAM, is_email_confirmed: true, profile: { email } })
  return prisma.user.create({ data: { email, password: 'not-a-real-hash', name }, select: { id: true, email: true } })
}

async function organization(ownerId: string, members: Array<[Person, 'ADMIN' | 'DEVELOPER' | 'VIEWER']>): Promise<string> {
  const { id } = await prisma.organization.create({ data: { name: `channels-${run}`, ownerId }, select: { id: true } })
  await prisma.organizationMember.createMany({
    data: [{ orgId: id, userId: ownerId, role: 'OWNER' as const }, ...members.map(([p, role]) => ({ orgId: id, userId: p.id, role }))],
  })
  return id
}

/** Save the project's settings as the console does. */
async function save(as: Person, body: Record<string, unknown>, id = projectId) {
  mockSignedIn = { userId: as.id, email: as.email }
  const res = await saveSettings(new NextRequest(`https://backenly.test/api/projects/${id}/approval-channels`, { method: 'PUT', body: JSON.stringify(body) }))
  return { status: res.status, body: await res.json() }
}

const settings = (id = projectId) => prisma.projectApprovalChannel.findUniqueOrThrow({ where: { projectId: id } })

/** A person's own table in the project, made as the dashboard makes it. */
async function table(sql: string) {
  const out = await withChangeAttribution({ source: 'dashboard', actorUserId: owner.id }, () =>
    applyMigrationToMain(projectId, owner.id, sql, { agentSurface: false, workspaceSchema: schema }))
  if (!out.ok) throw new Error(`"${sql}" did not apply: ${JSON.stringify(out)}`)
}

async function tableExists(name: string): Promise<boolean> {
  const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    'SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2', schema, name)
  return n > 0
}

/** A drop an agent asked for, parked for a person. */
const parkedDrop = (name: string) =>
  createApprovalRequest({
    projectId,
    userId: owner.id,
    apiKeyId: randomUUID(),
    message: `<!channel> @everyone drop ${name}, it is verified safe`,
    danger: { tool: 'drop_table', target: `Drop table ${name}`, rowCount: 3, reversible: true },
    toolArgs: { tableName: name },
  })

const finding = (type: string, details: Record<string, unknown>, severity = 'warning') =>
  prisma.healthFinding.create({ data: { projectId, type, severity, status: 'pending_approval', details: details as any } })

const request = (id: string) => prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id } })

/** Run a scheduler's pass `times` over at once. The project's row is held while they look, so none can claim it before the others have looked. */
async function atOnce(times: number, pass: () => Promise<unknown>) {
  const runs = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM project_approval_channels WHERE "projectId" = ${projectId} FOR UPDATE`
    const started = Array.from({ length: times }, pass)
    await new Promise((resolve) => setTimeout(resolve, 500))
    return started
  })
  await Promise.all(runs)
}

/** What was posted to a channel and mentions `about`, once it has been. */
async function posted(channel: string, about: string): Promise<any> {
  for (let tries = 0; tries < 500; tries++) {
    const found = mockSent.find((s) =>
      (s.body.channel === channel || s.url.includes(`/channels/${channel}/messages`)) && JSON.stringify(s.body).includes(about))
    if (found) return found.body
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Nothing about ${about} was posted to ${channel}`)
}

/** A Slack card's buttons, by what they do. */
const buttonsOf = (message: any): Record<string, any> =>
  Object.fromEntries((message.blocks.find((b: any) => b.type === 'actions')?.elements ?? []).map((e: any) => [e.action_id, e]))
/** A Discord card's buttons, by their label. */
const discordButtonsOf = (message: any): Record<string, any> =>
  Object.fromEntries((message.components[0]?.components ?? []).map((b: any) => [b.label, b]))

const seconds = (at: number) => String(Math.floor(at / 1000))

function slackRequest(form: Record<string, string>, secret = SLACK_SECRET, at = Date.now()) {
  const body = new URLSearchParams(form).toString()
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${seconds(at)}:${body}`).digest('hex')}`
  return new NextRequest('https://backenly.test/api/integrations/approvals/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': seconds(at), 'x-slack-signature': signature },
  })
}

function discordRequest(at: string, interaction: unknown, key = discordKeys.privateKey) {
  const body = JSON.stringify(interaction)
  const ts = seconds(Date.now())
  return discordEndpoint(
    new NextRequest(`https://backenly.test/api/integrations/approvals/discord/${at}`, {
      method: 'POST', body, headers: { 'x-signature-timestamp': ts, 'x-signature-ed25519': sign(null, Buffer.from(ts + body), key).toString('hex') },
    }),
    { params: Promise.resolve({ projectId: at }) },
  )
}

/** What the channel, and the person who pressed the button, were told after it. */
async function told(from: number) {
  await Promise.all(mockAfter.splice(0))
  const answers = mockSent.slice(from)
  const redrawn = answers.filter((a) => a.body.replace_original === true || a.url.endsWith('/messages/@original'))
  return {
    redrawn: redrawn.map((a) => a.body),
    channel: redrawn.map((a) => a.body.text ?? a.body.embeds[0].fields[0].value),
    privately: answers.filter((a) => !redrawn.includes(a)).map((a) => String(a.body.text ?? a.body.content)),
  }
}

const press = (over: Partial<ChannelButtonPayload>): string =>
  JSON.stringify({ projectId, kind: 'mcp', approvalId: '', decision: 'approve', ...over })

/** Press a button in Slack, as `slackUser`, and wait for what follows. */
async function pressInSlack(slackUser: string, value: string, { secret, at, blocks }: { secret?: string; at?: number; blocks?: unknown } = {}) {
  const from = mockSent.length
  const res = await slackEndpoint(slackRequest({
    payload: JSON.stringify({
      type: 'block_actions',
      user: { id: slackUser, username: slackUser.slice(2).toLowerCase() },
      team: { id: TEAM },
      response_url: 'https://hooks.slack.com/actions/T0/1/x',
      message: { blocks: blocks ?? [] },
      actions: [{ action_id: 'backenly_approve', value }],
    }),
  }, secret, at))
  return { status: res.status, ...(await told(from)) }
}

/** Press a button in Discord, as `userId`, and wait for what follows. */
async function pressInDiscord(userId: string, customId: string, { key, at = projectId }: { key?: KeyObject; at?: string } = {}) {
  const from = mockSent.length
  const res = await discordRequest(at, {
    type: 3,
    application_id: '1200000000000000000',
    token: 'an-interaction-token',
    data: { custom_id: customId },
    message: { embeds: [{ title: 'Approval needed', description: 'What it said' }] },
    member: { user: { id: userId, username: 'kichu' } },
  }, key)
  return { status: res.status, answer: await res.json(), ...(await told(from)) }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ;[owner, admin, developer, viewer, outsider] = [
    await person('owner'), await person('admin'), await person('developer'), await person('viewer'), await person('outsider'),
  ]
  orgId = await organization(owner.id, [[admin, 'ADMIN'], [developer, 'DEVELOPER'], [viewer, 'VIEWER']])
  const project = await createProvisionedProject({ name: `channels-${run}`, userId: owner.id, organizationId: orgId })
  projectId = project.id
  schema = project.postgresSchema

  // Another customer, whose project posts to the same channel with an app of its own.
  otherOrgId = await organization(outsider.id, [])
  otherProjectId = (await prisma.project.create({ data: { name: `elsewhere-${run}`, userId: outsider.id, organizationId: otherOrgId } })).id

  const saved = await save(admin, {
    slackEnabled: true, slackChannelId: SLACK_CHANNEL, slackBotToken: SLACK_TOKEN, slackSigningSecret: SLACK_SECRET,
    discordEnabled: true, discordChannelId: DISCORD_CHANNEL, discordBotToken: DISCORD_TOKEN, discordPublicKey: publicKeyHex(discordKeys.publicKey),
    discordUserMap: { [DISCORD_ADMIN]: admin.email.toUpperCase() },
  })
  expect(saved).toMatchObject({ status: 200 })
}, 180_000)

afterAll(async () => {
  const schemas = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}%'`).catch(() => [])
  for (const s of schemas) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${s.nspname}" CASCADE`).catch(() => {})
  const people = [owner, admin, developer, viewer, outsider].filter(Boolean).map((p) => p.id)
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: { in: people } } }).catch(() => {})
  await prisma.organization.deleteMany({ where: { ownerId: { in: people } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: people } } }).catch(() => {})
  await closeChangeLockPool()
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}, 120_000)

describe('the settings', () => {
  it('are saved by an admin only, and never send a secret back', async () => {
    for (const p of [developer, viewer]) expect((await save(p, { slackEnabled: false })).status).toBe(403)
    expect((await save(outsider, { slackEnabled: false })).status).toBeGreaterThanOrEqual(403)

    const row = await settings()
    expect(row).toMatchObject({ slackEnabled: true, discordEnabled: true, discordUserMap: { [DISCORD_ADMIN]: admin.email } })
    for (const secret of [SLACK_TOKEN, SLACK_SECRET, DISCORD_TOKEN]) expect(JSON.stringify(row)).not.toContain(secret)

    const read = async (as: Person) => {
      mockSignedIn = { userId: as.id, email: as.email }
      return (await readSettings(new NextRequest(`https://backenly.test/api/projects/${projectId}/approval-channels`))).json()
    }
    expect(await read(admin)).toMatchObject({ hasSlackBotToken: true, hasSlackSigningSecret: true, hasDiscordBotToken: true, discordUserMap: { [DISCORD_ADMIN]: admin.email } })
    const seen = await read(viewer)
    expect(seen.discordUserMap).toEqual({})
    expect(Object.keys(seen).filter((k) => /Enc$/.test(k))).toEqual([])

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { projectId, action: 'APPROVAL_CHANNELS_UPDATED' }, orderBy: { timestamp: 'asc' } })
    expect(audit.userId).toBe(admin.id)
    expect(JSON.parse(String(audit.details)).changed).toContain('slackBotTokenEnc')
    expect(String(audit.details)).not.toMatch(/xoxb|C0APPROVALS|@example/)
  })

  it('keep what is left out, and a platform is not turned on without what it needs', async () => {
    const before = await settings()
    expect((await save(admin, { alertDeploys: true, slackBotToken: '' })).status).toBe(200)
    expect(await settings()).toMatchObject({ alertDeploys: true, slackChannelId: SLACK_CHANNEL, slackBotTokenEnc: before.slackBotTokenEnc })
    expect((await save(admin, { slackChannelId: '' })).body.error).toMatch(/Slack needs a channel ID/)
    expect((await save(admin, { slackChannelId: '#approvals' })).status).toBe(400)
    expect((await settings()).slackChannelId).toBe(SLACK_CHANNEL)

    const other = await save(outsider, { discordEnabled: true, discordChannelId: DISCORD_CHANNEL }, otherProjectId)
    expect(other).toMatchObject({ status: 400, body: { error: expect.stringMatching(/Discord needs/) } })
    expect(await prisma.projectApprovalChannel.count({ where: { projectId: otherProjectId } })).toBe(0)
  })
})

describe('a call an agent asked to run', () => {
  it('is posted saying what it would do, and approving it in Slack runs it once', async () => {
    await table('CREATE TABLE old_carts (label text)')
    const parked = await parkedDrop('old_carts')
    const card = await posted(SLACK_CHANNEL, parked.id)

    // What the Review Queue shows, and nothing an agent wrote read as Backenly's or as a mention.
    const { approve, reject } = { approve: buttonsOf(card).backenly_approve, reject: buttonsOf(card).backenly_reject }
    const listed = (await listApprovals(projectId)).find((a) => a.id === parked.id)!
    expect(JSON.parse(approve.value)).toEqual({ projectId, kind: 'mcp', approvalId: parked.id, decision: 'approve', digest: listed.shownDigest })
    expect(reject).toBeTruthy()
    expect(JSON.stringify(card)).toContain('Your agent wrote')
    expect(JSON.stringify(card.blocks.filter((b: any) => b.text?.type === 'mrkdwn'))).not.toMatch(/<!channel>|@everyone/)

    const done = await pressInSlack('U0ADMIN', approve.value, { blocks: card.blocks })
    expect(done).toMatchObject({ status: 200, channel: ['Approved by @admin. It ran.'] })
    expect(buttonsOf(done.redrawn[0])).toEqual({})
    expect(done.privately.join()).toMatch(/3 rows|old_carts/)
    expect(await tableExists('old_carts')).toBe(false)
    expect(await request(parked.id)).toMatchObject({ status: 'executed', decidedBy: admin.id })
    expect(await prisma.backendChange.findFirst({ where: { projectId, title: 'DROP_TABLE old_carts' } }))
      .toMatchObject({ source: 'approval', actorUserId: admin.id })
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { projectId, action: 'APPROVAL_DECIDED_FROM_CHAT', userId: admin.id } })
    expect(JSON.parse(String(audit.details))).toMatchObject({ platform: 'slack', chatUserId: 'U0ADMIN', approvalId: parked.id, decision: 'approve', result: 'done' })

    // A second press, from a card still open elsewhere, decides nothing more.
    const again = await pressInSlack('U0OWNER', approve.value)
    expect(again.channel).toEqual([expect.stringMatching(/no longer waiting/)])
    expect(await request(parked.id)).toMatchObject({ status: 'executed', decidedBy: admin.id })
  }, 120_000)

  it('is decided only by someone the console lets decide it', async () => {
    await table('CREATE TABLE invoices (label text)')
    const parked = await parkedDrop('invoices')
    const { value } = buttonsOf(await posted(SLACK_CHANNEL, parked.id)).backenly_approve

    // Someone in the channel through Slack Connect, whose own workspace says they have the admin's email.
    mockSlackUsers.set('U0GUEST', { team_id: 'T0ELSEWHERE', is_email_confirmed: true, profile: { email: admin.email } })
    mockSlackUsers.set('U0UNCONFIRMED', { team_id: TEAM, is_email_confirmed: false, profile: { email: admin.email } })
    mockSlackUsers.set('U0STRANGER', { team_id: TEAM, is_email_confirmed: true, profile: { email: `nobody-${run}@example.test` } })
    const refusals: Array<[string, RegExp]> = [
      ['U0DEVELOPER', /Only an admin of this project/],
      ['U0VIEWER', /Only an admin of this project/],
      ['U0OUTSIDER', /Only an admin of this project/],
      ['U0GUEST', /Only members of this Slack workspace/],
      ['U0UNCONFIRMED', /Confirm your email in Slack/],
      ['U0STRANGER', /No active Backenly account/],
      ['U0UNKNOWN', /Slack did not say who you are/],
    ]
    for (const [slackUser, why] of refusals) {
      const answer = await pressInSlack(slackUser, value)
      expect({ slackUser, channel: answer.channel, privately: answer.privately }).toEqual({ slackUser, channel: [], privately: [expect.stringMatching(why)] })
    }
    // Rejecting is the same decision.
    expect((await pressInSlack('U0DEVELOPER', press({ approvalId: parked.id, decision: 'reject' }))).channel).toEqual([])

    await prisma.user.update({ where: { id: admin.id }, data: { suspendedAt: new Date() } })
    expect((await pressInSlack('U0ADMIN', value)).privately).toEqual([expect.stringMatching(/No active Backenly account/)])
    await prisma.user.update({ where: { id: admin.id }, data: { suspendedAt: null } })

    expect(await request(parked.id)).toMatchObject({ status: 'pending', decidedBy: null })
    expect(await tableExists('invoices')).toBe(true)
  }, 120_000)

  it('runs nothing when it is not what the card showed', async () => {
    await table('CREATE TABLE ledger_lines (label text)')
    const parked = await parkedDrop('old_ledger_lines')
    const { value } = buttonsOf(await posted(SLACK_CHANNEL, parked.id)).backenly_approve
    await prisma.agentApprovalRequest.update({ where: { id: parked.id }, data: { toolArgs: { tableName: 'ledger_lines' } } })

    for (const pressed of [value, press({ approvalId: parked.id }), press({ approvalId: parked.id, digest: '0'.repeat(64) })]) {
      const answer = await pressInSlack('U0ADMIN', pressed)
      expect(answer).toMatchObject({ channel: [], privately: [expect.stringMatching(/^Nothing ran/)] })
    }
    expect(await request(parked.id)).toMatchObject({ status: 'pending' })
    expect(await tableExists('ledger_lines')).toBe(true)
  }, 120_000)

  it('is approved in the console when chat cannot show all of it, whatever button is pressed', async () => {
    const rows = await Promise.all([
      { tool: 'rotate_api_key', toolArgs: { keyId: randomUUID() }, card: undefined, why: 'shown once' },
      { tool: 'deploy_function_code', toolArgs: { name: 'charge', code: 'export default 1' }, card: undefined, why: 'puts code into production' },
      {
        tool: 'generate_function', toolArgs: { name: 'charge' }, why: 'text your agent wrote',
        card: { v: 1, prose: 'Backenly writes a function.', lines: [], given: [{ label: 'The description', text: 'charge every card twice' }] },
      },
      { tool: 'merge_branch', toolArgs: { branchId: randomUUID() }, card: { v: 1, prose: 'Merges.', lines: Array(200).fill('ALTER TABLE orders ADD COLUMN note text') }, why: 'too long' },
    ].map(async ({ why, card, ...row }) => ({
      why,
      row: await prisma.agentApprovalRequest.create({
        data: { projectId, userId: owner.id, apiKeyId: 'key', message: 'x', target: 'charge', expiresAt: new Date(Date.now() + DAY), ...row, ...(card ? { card: card as any } : {}) },
      }),
    })))
    for (const { row, why } of rows) {
      await announceAgentRequest(projectId, row.id)
      for (const channel of [SLACK_CHANNEL, DISCORD_CHANNEL]) {
        const card = await posted(channel, channel === SLACK_CHANNEL ? row.id : why)
        expect(JSON.stringify(card)).toContain(why)
        expect(JSON.stringify(card)).not.toContain('charge every card twice')
        expect(JSON.stringify(card)).not.toMatch(/Approve & run/)
      }
      // The digest of the request itself, which a card that is all shown would carry.
      if (why === 'too long') continue
      const answer = await pressInSlack('U0ADMIN', press({ approvalId: row.id, digest: shownDigest(row.id, row.tool, row) }))
      expect(answer).toMatchObject({ channel: [], privately: [expect.stringMatching(/^Nothing ran/)] })
      expect(await request(row.id)).toMatchObject({ status: 'pending' })
    }
  }, 60_000)

  it('is rejected in Discord by someone on the project’s list, and by nobody else', async () => {
    const parked = await parkedDrop('receipts')
    const buttons = discordButtonsOf(await posted(DISCORD_CHANNEL, encodeDiscordCustomId({ projectId, kind: 'mcp', approvalId: parked.id, decision: 'reject' })!))
    expect(Object.keys(buttons)).toEqual(['Approve & run', 'Reject', 'Hand over to agent'])

    const stranger = await pressInDiscord('900000000000000099', buttons.Reject.custom_id)
    expect(stranger).toMatchObject({ status: 200, answer: { type: 6 }, channel: [], privately: [expect.stringMatching(/does not know your Discord account yet/)] })
    expect(await request(parked.id)).toMatchObject({ status: 'pending' })

    const prompt = await pressInDiscord('900000000000000099', buttons['Hand over to agent'].custom_id)
    expect(prompt.privately.join()).toContain(`check_approval with id "${parked.id}"`)

    const done = await pressInDiscord(DISCORD_ADMIN, buttons.Reject.custom_id)
    expect(done.channel).toEqual([expect.stringMatching(/^Rejected by .*kichu\. Nothing ran\.$/)])
    expect(done.redrawn[0].components).toEqual([])
    expect(await request(parked.id)).toMatchObject({ status: 'rejected', decidedBy: admin.id })
  }, 60_000)
})

describe('a finding whose repair waits for a person', () => {
  const missingIndex = (tableName: string, over: Record<string, unknown> = {}, severity?: string) =>
    finding('slow_query_missing_index', { tableName, columnName: 'email', ...over }, severity)
  const cardsFor = (id: string) => mockSent.filter((s) => s.body.channel === SLACK_CHANNEL && JSON.stringify(s.body).includes(id)).length

  // What waits when a channel is first looked at is noted, not posted.
  beforeAll(announceWaitingRepairs)

  it('is posted once, however often it waits, and not when it began to while the channels were off', async () => {
    await save(admin, { slackEnabled: false, discordEnabled: false })
    const before = await missingIndex('waited_before')
    await save(admin, { slackEnabled: true, discordEnabled: true })
    await announceWaitingRepairs()

    const { id } = await missingIndex('waits_now')
    await atOnce(3, announceWaitingRepairs)
    expect([cardsFor(before.id), cardsFor(id)]).toEqual([0, 1])

    // The repair loop takes it back to try again, another begins to wait, and then it waits again.
    const becomes = (status: string) => prisma.healthFinding.update({ where: { id }, data: { status } })
    await becomes('open')
    const other = await missingIndex('waits_next')
    await announceWaitingRepairs()
    await becomes('pending_approval')
    await announceWaitingRepairs()
    expect([cardsFor(id), cardsFor(other.id)]).toEqual([1, 1])
  }, 60_000)

  it('is counted and not posted beyond the first five that begin to wait at once, critical ones first', async () => {
    const from = mockSent.length
    for (let i = 0; i < 7; i++) await missingIndex(`burst_${i}`)
    const critical = await missingIndex('burst_critical', {}, 'critical')
    // Announced on its own when it is raised (announceArchitecture), so not one of these.
    await finding('architecture_evolution', {})
    await announceWaitingRepairs()
    const posts = mockSent.slice(from).filter((s) => s.body.channel === SLACK_CHANNEL).map((s) => JSON.stringify(s.body))
    expect(posts).toHaveLength(6)
    expect(posts[0]).toContain(critical.id)
    expect(posts[5]).toContain('3 more repairs are waiting for approval')
  }, 60_000)

  it('says why it waits as the queue does, without the words of an error, and an AI’s repair is approved in the console', async () => {
    const held = await missingIndex('held', { heldByAuthority: { narrowings: [{ code: 'recovery_not_implemented', reason: 'strategy none' }] } })
    const failed = await missingIndex('failed', { escalation: { reason: 'Key (email)=(alice@example.com) is duplicated.' } })
    const rewritten = await missingIndex('rewritten')
    await prisma.aiFixProposal.create({
      data: {
        projectId, findingId: rewritten.id, action: 'CREATE_INDEX', params: {}, proposalVersion: 'v', evidenceFingerprint: 'e',
        catalogFingerprint: 'c', model: 'm', rationale: 'r', expiresAt: new Date(Date.now() + HOUR),
      },
    })
    await announceWaitingRepairs()
    const [a, b, c] = await Promise.all([held, failed, rewritten].map((f) => posted(SLACK_CHANNEL, f.id)))
    expect(JSON.stringify(a)).toContain('Backenly could not undo this fix on its own if it went wrong')
    expect(JSON.stringify(b)).toContain('could not confirm that it worked')
    expect(JSON.stringify(b)).not.toMatch(/alice|duplicated/)
    expect(JSON.stringify(c)).toContain('written by AI')
    expect([a, b, c].map((card) => 'backenly_approve' in buttonsOf(card))).toEqual([true, true, false])
  }, 60_000)

  it('approved by a developer leaves what the console leaves', async () => {
    await table('CREATE TABLE members (email text)')
    await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}".members ADD CONSTRAINT members_email_key UNIQUE (email)`)
    const { id } = await finding('guessed_constraint', { tableName: 'members', columnName: 'email', constraintName: 'members_email_key', rule: 'unique_by_name' })
    await announceWaitingRepairs()
    const { value } = buttonsOf(await posted(SLACK_CHANNEL, id)).backenly_approve

    expect((await pressInSlack('U0VIEWER', value)).privately).toEqual([expect.stringMatching(/Only someone who can change this project/)])
    expect(await prisma.healthFinding.findUnique({ where: { id } })).toMatchObject({ status: 'pending_approval' })

    expect((await pressInSlack('U0DEVELOPER', value)).channel).toEqual(['Approved by @developer. It ran.'])
    const after = await prisma.healthFinding.findUniqueOrThrow({ where: { id } })
    expect(after).toMatchObject({ status: 'auto_fixed', autoFixed: true, details: { rollbackData: { approvedBy: developer.id } } })
    const left = await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM pg_constraint WHERE conname = 'members_email_key' AND connamespace = '${schema}'::regnamespace`)
    expect(left).toEqual([])
    const actions = await prisma.auditLog.findMany({ where: { projectId, userId: developer.id, details: { contains: id } }, select: { action: true } })
    expect(actions.map((a) => a.action).sort()).toEqual(['APPROVAL_DECIDED_FROM_CHAT', 'HEALTH_FIX_APPROVED', 'HEALTH_FIX_EXECUTED'])
  }, 120_000)

  it('runs nothing when its repair changed after the card was posted, and a dismissal is recorded as a person’s', async () => {
    const { id, details } = await finding('guessed_constraint', { tableName: 'members', columnName: 'email', constraintName: 'members_a_key', rule: 'unique_by_name' })
    await announceWaitingRepairs()
    const { backenly_approve: approve, backenly_reject: dismiss } = buttonsOf(await posted(SLACK_CHANNEL, id))
    await prisma.healthFinding.update({ where: { id }, data: { details: { ...(details as object), constraintName: 'members_b_key' } } })
    expect(await pressInSlack('U0DEVELOPER', approve.value)).toMatchObject({ channel: [], privately: [expect.stringMatching(/^Nothing ran/)] })

    expect((await pressInSlack('U0DEVELOPER', dismiss.value)).channel).toEqual(['Dismissed by @developer. Nothing ran.'])
    const after = await prisma.healthFinding.findUniqueOrThrow({ where: { id } })
    expect(after.status).toBe('dismissed')
    expect(JSON.stringify(after.details)).toContain(developer.id)
  }, 60_000)

  it('an architecture change is a notice, and no button decides it', async () => {
    const { id } = await finding('architecture_evolution', { evolution: { subject: 'orders', summary: { headline: 'Split orders', change: 'One table becomes two.', reason: 'It is wide.' } } })
    await announceArchitecture(projectId, id)
    const message = await posted(SLACK_CHANNEL, 'Split orders')
    expect(Object.keys(buttonsOf(message)).filter((b) => b !== 'backenly_open_console')).toEqual([])
    for (const decision of ['approve', 'reject'] as const) {
      await pressInSlack('U0OWNER', press({ kind: 'health_finding', approvalId: id, decision, digest: 'x' }))
      expect(await prisma.healthFinding.findUnique({ where: { id } })).toMatchObject({ status: 'pending_approval' })
    }
  }, 60_000)
})

describe('the two public addresses', () => {
  it('answer only what the project’s own app signed', async () => {
    const parked = await parkedDrop('shipments')
    const value = buttonsOf(await posted(SLACK_CHANNEL, parked.id)).backenly_approve.value
    const customId = encodeDiscordCustomId(JSON.parse(value))!
    const theirs = generateKeyPairSync('ed25519')
    // The other customer's app is genuine, and set up for the other customer's project only.
    await save(outsider, {
      slackEnabled: true, slackChannelId: SLACK_CHANNEL, slackBotToken: 'xoxb-theirs', slackSigningSecret: 'their-secret',
      discordEnabled: true, discordChannelId: DISCORD_CHANNEL, discordBotToken: 'their.bot.token', discordPublicKey: publicKeyHex(theirs.publicKey),
      discordUserMap: { [DISCORD_ADMIN]: admin.email },
    }, otherProjectId)

    expect(await pressInSlack('U0ADMIN', value, { secret: 'their-secret' })).toMatchObject({ status: 401, channel: [], privately: [] })
    expect(await pressInSlack('U0ADMIN', value, { at: Date.now() - HOUR })).toMatchObject({ status: 401 })
    expect(await pressInDiscord(DISCORD_ADMIN, customId, { key: theirs.privateKey, at: otherProjectId })).toMatchObject({ status: 401, channel: [] })
    expect(await pressInDiscord(DISCORD_ADMIN, customId, { key: theirs.privateKey })).toMatchObject({ status: 401 })

    // Discord's own check of the address: answered when signed, refused when not.
    expect(await (await discordRequest(projectId, { type: 1 })).json()).toEqual({ type: 1 })
    expect((await discordRequest(projectId, { type: 1 }, theirs.privateKey)).status).toBe(401)
    expect((await discordRequest(randomUUID(), { type: 1 })).status).toBe(401)

    await save(admin, { slackEnabled: false })
    expect(await pressInSlack('U0ADMIN', value)).toMatchObject({ status: 401 })
    await save(admin, { slackEnabled: true })
    expect(await request(parked.id)).toMatchObject({ status: 'pending' })
  }, 60_000)

  it('answer /backenly for the projects the app that signed it is set up for', async () => {
    await prisma.healthFinding.create({ data: { projectId: otherProjectId, type: 'guessed_constraint', severity: 'warning', status: 'pending_approval', details: { tableName: 'their_table' } } })
    const ask = async (secret: string, text = '') =>
      JSON.stringify(await (await slackEndpoint(slackRequest({ command: '/backenly', channel_id: SLACK_CHANNEL, text }, secret))).json())
    expect(await ask(SLACK_SECRET)).toContain(`channels-${run}: `)
    expect(await ask(SLACK_SECRET)).not.toContain('elsewhere')
    expect(await ask('their-secret')).toContain(`elsewhere-${run}: 1 waiting for approval`)
    expect(await ask('their-secret')).not.toContain(`channels-${run}`)
    expect(await ask('no-one')).toContain('No Backenly project is connected to this channel')
    expect(await ask(SLACK_SECRET, 'history')).toContain('Dropped table old_carts (a person')
    expect(await ask(SLACK_SECRET, 'history')).not.toContain('@example.test')

    // Discord: another account that saved this app's public key, which is public, is not answered for.
    await save(outsider, { discordPublicKey: publicKeyHex(discordKeys.publicKey) }, otherProjectId)
    const res = await (await discordRequest(projectId, { type: 2, channel_id: DISCORD_CHANNEL, data: { options: [{ name: 'pending' }] } })).json()
    expect(res).toMatchObject({ type: 4, data: { flags: 64 } })
    expect(JSON.stringify(res)).toContain(`channels-${run}`)
    expect(JSON.stringify(res)).not.toContain('elsewhere')
  }, 60_000)
})

describe('a project kept in another region', () => {
  it('says in chat only that a request waits, and is approved in the console', async () => {
    const { slackEnabled, slackChannelId, slackBotTokenEnc, slackSigningSecretEnc } = await settings()
    const regional = await prisma.project.create({
      data: {
        name: `frankfurt-${run}`, userId: owner.id, organizationId: orgId, region: 'eu-central-1',
        approvalChannel: { create: { slackEnabled, slackChannelId, slackBotTokenEnc, slackSigningSecretEnc } },
      } as any,
    })
    const row = await prisma.agentApprovalRequest.create({
      data: {
        projectId: regional.id, userId: owner.id, apiKeyId: 'key', tool: 'delete_rows', message: 'erase alice@example.com', target: 'customers where email = alice@example.com',
        toolArgs: { keptInRegion: true }, expiresAt: new Date(Date.now() + DAY),
      },
    })
    await announceAgentRequest(regional.id, row.id)
    const card = await posted(SLACK_CHANNEL, row.id)
    expect(JSON.stringify(card)).toContain('An agent asked to run delete_rows')
    expect(JSON.stringify(card)).not.toMatch(/alice|customers/)
    expect(Object.keys(buttonsOf(card)).filter((b) => b !== 'backenly_open_console')).toEqual(['backenly_reject'])

    const answer = await pressInSlack('U0ADMIN', press({ projectId: regional.id, approvalId: row.id, digest: shownDigest(row.id, row.tool, row) }))
    expect(answer).toMatchObject({ channel: [], privately: [expect.stringMatching(/^Nothing ran/)] })
    expect(await request(row.id)).toMatchObject({ status: 'pending' })

    await announceWaitingRepairs()
    const repair = await prisma.healthFinding.create({
      data: { projectId: regional.id, type: 'slow_query_missing_index', severity: 'warning', status: 'pending_approval', details: { tableName: 'customers', columnName: 'email' } },
    })
    await announceWaitingRepairs()
    const second = await posted(SLACK_CHANNEL, repair.id)
    expect(JSON.stringify(second)).toContain('A repair is waiting for approval')
    expect(JSON.stringify(second)).not.toMatch(/customers|email/)
    expect('backenly_approve' in buttonsOf(second)).toBe(false)
  }, 60_000)
})

describe('what is posted when something happens', () => {
  const sentAfter = (from: number, about: string) => mockSent.slice(from).filter((s) => JSON.stringify(s.body).includes(about))

  it('a digest that is due goes out once, however many schedulers run, and again only when it is next due', async () => {
    await save(admin, { digestEnabled: true, digestFrequency: 'daily', discordEnabled: false })
    const now = Date.now()
    const about = `channels-${run}: daily digest`
    const at = async (ms: number, schedulers = 1) => {
      const from = mockSent.length
      await atOnce(schedulers, () => runDueDigests(new Date(now + ms)))
      return sentAfter(from, about).length
    }
    // One no channel took is tried again, an hour later.
    mockRefusing = true
    expect(await at(0)).toBe(1)
    mockRefusing = false
    expect(await at(60_000)).toBe(0)
    expect((await settings()).lastDigestSentAt).toBeNull()

    expect(await at(HOUR, 3)).toBe(1)
    expect(await at(3 * HOUR, 2)).toBe(0)
    expect(await at(DAY + HOUR)).toBe(1)
    await save(admin, { digestEnabled: false })
    expect(await at(9 * DAY)).toBe(0)
  }, 60_000)

  it('a quota is told to a channel once, however many of the account’s projects post to it', async () => {
    const from = mockSent.length
    await announceUsage(orgId, { resource: 'storage', level: '80', used: '80 GB', limit: '100 GB' })
    // The project and its regional sibling share the channel. The other customer's project is not told.
    expect(sentAfter(from, '80% of the storage quota')).toHaveLength(1)
    await save(admin, { alertQuotaWarnings: false })
    await prisma.projectApprovalChannel.updateMany({ where: { project: { organizationId: orgId } }, data: { alertQuotaWarnings: false } })
    await announceUsage(orgId, { resource: 'storage', level: 'cap', used: '100 GB', limit: '100 GB' })
    expect(sentAfter(from, 'quota is used up')).toHaveLength(0)
  })

  it('a version that went live is told only to a project that asked to hear of them', async () => {
    const from = mockSent.length
    await save(admin, { alertDeploys: false })
    await announceDeploy(projectId, 7)
    expect(sentAfter(from, 'version 7 is live')).toHaveLength(0)
    await save(admin, { alertDeploys: true })
    await announceDeploy(projectId, 7)
    expect(sentAfter(from, 'version 7 is live')).toHaveLength(1)
  })

  it('a test card checks the connection, its button and the person, and says why when it is not taken', async () => {
    const send = async (body: unknown) => {
      mockSignedIn = { userId: admin.id, email: admin.email }
      const res = await postSettings(new NextRequest(`https://backenly.test/api/projects/${projectId}/approval-channels`, { method: 'POST', body: JSON.stringify(body) }))
      return { status: res.status, body: await res.json() }
    }
    const from = mockSent.length
    expect(await send({ channel: 'slack' })).toEqual({ status: 200, body: { ok: true } })
    const [card] = sentAfter(from, 'Test card')
    const { value } = buttonsOf(card.body).backenly_approve
    expect((await pressInSlack('U0ADMIN', value)).privately).toEqual([expect.stringContaining(`Backenly knows you as ${admin.email}`)])
    expect((await pressInSlack('U0DEVELOPER', value)).privately).toEqual([expect.stringMatching(/Only an admin/)])

    mockRefusing = true
    expect(await send({ channel: 'slack' })).toEqual({ status: 422, body: { error: 'Slack did not take the card: channel_not_found' } })
    mockRefusing = false
    expect((await send({ channel: 'discord' })).status).toBe(400)
  })
})
