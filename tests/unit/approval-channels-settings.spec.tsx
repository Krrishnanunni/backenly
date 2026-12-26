/**
 * @jest-environment jsdom
 */

/**
 * Project settings, Approval channels: the address Discord is given names the
 * project, a saved secret is never shown and is kept when left empty, only an
 * admin can change anything, and a refusal is said in the server's words.
 */

import { act, fireEvent, render, screen } from '@testing-library/react'
import { ApprovalChannelsSection } from '@/components/settings/ApprovalChannelsSection'

const saved = {
  slackEnabled: true, slackChannelId: 'C0123456789', slackHighRiskChannelId: '', slackAutonomyChannelId: '',
  hasSlackBotToken: true, hasSlackSigningSecret: true,
  discordEnabled: false, discordChannelId: '', discordHighRiskChannelId: '', discordAutonomyChannelId: '', discordPublicKey: '',
  hasDiscordBotToken: false, discordUserMap: { '900000000000000001': 'ada@example.test' },
  alertQuotaWarnings: true, alertDeploys: false, digestEnabled: false, digestFrequency: 'weekly', lastDigestSentAt: null,
}

let sent: Array<{ method: string; body: any }>
let answer: { status: number; body: unknown }

beforeEach(() => {
  sent = []
  answer = { status: 200, body: saved }
  global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method) sent.push({ method: init.method, body: JSON.parse(String(init.body)) })
    const { status, body } = init?.method ? answer : { status: 200, body: saved }
    return { ok: status < 400, status, json: async () => body } as Response
  }) as unknown as typeof fetch
})

const show = async (canAdminister = true) => {
  await act(async () => {
    render(<ApprovalChannelsSection projectId="p1" canAdminister={canAdminister} />)
  })
}
const type = (label: string, value: string) => fireEvent.change(screen.getAllByLabelText(label)[0], { target: { value } })
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })))

it('gives each platform its own address, Discord’s naming the project', async () => {
  await show()
  expect(screen.getByText(/\/api\/integrations\/approvals\/slack$/)).toBeTruthy()
  expect(screen.getByText(/\/api\/integrations\/approvals\/discord\/p1$/)).toBeTruthy()
})

it('saves what was typed, sends an untouched secret empty, and forgets a typed one', async () => {
  await show()
  expect(screen.getByLabelText<HTMLInputElement>('Bot token (saved)').value).toBe('')
  type('Signing secret (saved)', 'a-new-secret')
  type('Discord user ID', ' 900000000000000002 ')
  type('Backenly email', 'Grace@Example.test')
  await press('Add')
  await press('Remove ada@example.test')
  await press('Save')
  expect(sent).toEqual([{ method: 'PUT', body: expect.objectContaining({
    slackChannelId: 'C0123456789', slackBotToken: '', slackSigningSecret: 'a-new-secret',
    discordUserMap: { '900000000000000002': 'grace@example.test' },
  }) }])
  expect(screen.getByRole('status').textContent).toBe('Approval channels saved.')
  expect(screen.getByLabelText<HTMLInputElement>('Signing secret (saved)').value).toBe('')
})

it('says why the server refused, and keeps what was typed', async () => {
  await show()
  answer = { status: 400, body: { error: 'Slack needs a channel ID, a bot token and a signing secret before it can be on.' } }
  type('Channel ID', '')
  await press('Save')
  expect(screen.getByRole('alert').textContent).toMatch(/^Slack needs a channel ID/)
  expect(screen.getAllByLabelText<HTMLInputElement>('Channel ID')[0].value).toBe('')
})

it('can only be read by someone who is not an admin', async () => {
  await show(false)
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Send test card' })).toBeNull()
  expect(screen.queryByText('Who may decide in Discord')).toBeNull()
  for (const field of screen.getAllByRole<HTMLInputElement>('textbox')) expect(field.matches(':disabled')).toBe(true)
  for (const control of screen.getAllByRole<HTMLButtonElement>('switch')) expect(control.disabled).toBe(true)
  expect(screen.getByText('Only an owner or admin can change this.')).toBeTruthy()
})
