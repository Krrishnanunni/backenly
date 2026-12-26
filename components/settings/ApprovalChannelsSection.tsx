'use client'

/**
 * Project settings, Approval channels: the Slack and Discord channels a
 * project's approval requests are posted to, and what else is posted there
 * (lib/approvals/channels, docs/APPROVAL_CHANNELS_SETUP.md).
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Plus, Send, Trash2 } from 'lucide-react'
import { CopyField, IconButton, KitButton, KitField, KitInput, KitSwitch, Segmented } from '@/components/inspector/kit'
import { Panel, Section } from '@/components/autonomy/rows'
import { FOCUS } from '@/components/console/tokens'
import { ErrorRow, RefusedLine } from '@/components/console/states'

const GUIDE = 'https://github.com/backenly/backenly/blob/main/docs/APPROVAL_CHANNELS_SETUP.md'

/** What the settings route returns. A secret is never sent back, only whether one is saved. */
interface ChannelConfig {
  slackEnabled: boolean
  slackChannelId: string
  slackHighRiskChannelId: string
  slackAutonomyChannelId: string
  hasSlackBotToken: boolean
  hasSlackSigningSecret: boolean
  discordEnabled: boolean
  discordChannelId: string
  discordHighRiskChannelId: string
  discordAutonomyChannelId: string
  discordPublicKey: string
  hasDiscordBotToken: boolean
  discordUserMap: Record<string, string>
  alertQuotaWarnings: boolean
  alertDeploys: boolean
  digestEnabled: boolean
  digestFrequency: 'weekly' | 'daily'
  lastDigestSentAt: string | null
}

const NOTHING_TYPED = { slackBotToken: '', slackSigningSecret: '', discordBotToken: '' }

export function ApprovalChannelsSection({ projectId, canAdminister }: { projectId: string; canAdminister: boolean }) {
  const [cfg, setCfg] = useState<ChannelConfig | null>(null)
  const [failed, setFailed] = useState(false)
  const [secrets, setSecrets] = useState(NOTHING_TYPED)
  const [busy, setBusy] = useState<'save' | 'slack' | 'discord' | 'digest' | null>(null)
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null)

  const route = `/api/projects/${projectId}/approval-channels`

  const read = useCallback(async () => {
    const res = await fetch(route, { credentials: 'include' }).catch(() => null)
    const body = res?.ok ? await res.json().catch(() => null) : null
    if (body) setCfg(body)
    setFailed(!body)
  }, [route])

  useEffect(() => {
    void read()
  }, [read])

  /** Ask the server for something, and say under the form what came of it. */
  const ask = async (what: NonNullable<typeof busy>, method: 'PUT' | 'POST', body: unknown, done: string) => {
    setBusy(what)
    setSaid(null)
    const res = await fetch(route, {
      method,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null)
    const answer = (await res?.json().catch(() => null)) ?? {}
    setSaid(res?.ok ? { ok: true, text: done } : { ok: false, text: answer.error || 'That did not work. Try again.' })
    setBusy(null)
    return res?.ok ? answer : null
  }

  if (!cfg) {
    return failed ? (
      <Section id="approval-channels" title="Approval channels">
        <Panel>
          <ErrorRow things="this project’s approval channels" onRetry={() => void read()} />
        </Panel>
      </Section>
    ) : null
  }

  const locked = !canAdminister || busy === 'save'
  const set = (patch: Partial<ChannelConfig>) => setCfg((c) => (c ? { ...c, ...patch } : c))

  const save = async () => {
    const saved = await ask('save', 'PUT', { ...cfg, ...secrets }, 'Approval channels saved.')
    if (!saved) return
    setCfg(saved)
    setSecrets(NOTHING_TYPED)
  }

  type TextKey =
    | 'slackChannelId' | 'slackHighRiskChannelId' | 'slackAutonomyChannelId'
    | 'discordChannelId' | 'discordHighRiskChannelId' | 'discordAutonomyChannelId' | 'discordPublicKey'
  const field = (label: string, key: TextKey, placeholder: string) => (
    <KitField label={label}>
      <KitInput value={cfg[key]} onChange={(e) => set({ [key]: e.target.value })} placeholder={placeholder} />
    </KitField>
  )
  const secret = (label: string, key: keyof typeof secrets, saved: boolean, placeholder: string) => (
    <KitField label={saved ? `${label} (saved)` : label}>
      <KitInput
        type="password"
        autoComplete="off"
        value={secrets[key]}
        onChange={(e) => setSecrets((s) => ({ ...s, [key]: e.target.value }))}
        placeholder={saved ? 'Leave empty to keep it' : placeholder}
      />
    </KitField>
  )
  const toggle = (label: string, hint: string, key: 'alertQuotaWarnings' | 'alertDeploys' | 'digestEnabled') => (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div>
        <p className="text-[13px] leading-[20px] text-zinc-200">{label}</p>
        <p className="text-[12.5px] leading-[18px] text-zinc-400">{hint}</p>
      </div>
      <KitSwitch label={label} checked={cfg[key]} onChange={(on) => set({ [key]: on })} disabled={locked} />
    </div>
  )
  const testButton = (platform: 'slack' | 'discord', saved: boolean) =>
    canAdminister &&
    saved && (
      <KitButton
        size="sm"
        icon={Send}
        loading={busy === platform}
        disabled={busy !== null}
        onClick={() => void ask(platform, 'POST', { channel: platform }, `Test card sent to ${platform === 'slack' ? 'Slack' : 'Discord'}.`)}
      >
        Send test card
      </KitButton>
    )

  const endpoint = `${typeof window === 'undefined' ? '' : window.location.origin}/api/integrations/approvals`

  return (
    <Section
      id="approval-channels"
      title="Approval channels"
      description="Approve or reject what your agents ask for, and Backenly’s own repairs, from Slack or Discord. Everyone in a channel can read its cards and use /backenly there, so use a private one. A button counts only for someone whose role here allows the decision."
    >
      <Panel>
        <div className="divide-y divide-white/[0.06]">
          <Platform
            name="Slack"
            enabled={cfg.slackEnabled}
            onEnable={(on) => set({ slackEnabled: on })}
            locked={locked}
            urlLabel="Request URL"
            url={`${endpoint}/slack`}
            test={testButton('slack', cfg.hasSlackBotToken && !!cfg.slackChannelId)}
            steps={[
              <>At <A href="https://api.slack.com/apps">api.slack.com/apps</A>, create an app from scratch in your workspace.</>,
              <>Under <B>OAuth &amp; Permissions</B>, add the bot token scopes <C>chat:write</C>, <C>users:read</C> and <C>users:read.email</C>. Install the app and copy the <B>Bot User OAuth Token</B>.</>,
              <>Copy the <B>Signing Secret</B> from <B>Basic Information</B>.</>,
              <>Invite the app to your channel with <C>/invite</C>. The channel ID is at the end of the channel’s details.</>,
              <>Fill in the fields above, turn Slack on and save.</>,
              <>Under <B>Interactivity &amp; Shortcuts</B>, turn interactivity on and paste the Request URL.</>,
              <>To use <C>/backenly</C>, create it under <B>Slash Commands</B> with the same Request URL.</>,
              <>Send a test card and press its button. The answer says who Backenly takes you for: the account with your Slack email.</>,
            ]}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              {field('Channel ID', 'slackChannelId', 'C0123456789')}
              {secret('Bot token', 'slackBotToken', cfg.hasSlackBotToken, 'xoxb-...')}
              {secret('Signing secret', 'slackSigningSecret', cfg.hasSlackSigningSecret, 'From Basic Information')}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {field('Channel ID for high-risk requests (optional)', 'slackHighRiskChannelId', 'The channel above')}
              {field('Channel ID for Backenly’s own checks (optional)', 'slackAutonomyChannelId', 'The channel above')}
            </div>
          </Platform>

          <Platform
            name="Discord"
            enabled={cfg.discordEnabled}
            onEnable={(on) => set({ discordEnabled: on })}
            locked={locked}
            urlLabel="Interactions endpoint URL"
            url={`${endpoint}/discord/${projectId}`}
            test={testButton('discord', cfg.hasDiscordBotToken && !!cfg.discordChannelId)}
            steps={[
              <>In the <A href="https://discord.com/developers/applications">Discord Developer Portal</A>, create an application and copy its <B>Public Key</B> from <B>General Information</B>.</>,
              <>Under <B>Bot</B>, reset the token and copy it.</>,
              <>Under <B>OAuth2</B>, <B>URL Generator</B>, choose the scope <C>bot</C> and the permissions <C>View Channels</C>, <C>Send Messages</C> and <C>Embed Links</C>. Open the URL it makes and add the bot to your server.</>,
              <>In Discord, turn on <B>Developer Mode</B> under <B>User Settings</B>, <B>Advanced</B>. Right-click the channel and copy its ID.</>,
              <>Fill in the fields above, turn Discord on and save. Discord checks the address in the next step, so this comes first.</>,
              <>Back under <B>General Information</B>, paste the <B>Interactions Endpoint URL</B> and save.</>,
              <>List who may decide: right-click a person in Discord, copy their user ID, and add it above with the email they sign in to Backenly with.</>,
              <>To use <C>/backenly</C>, register the command once. The <A href={GUIDE}>setup guide</A> has the request to send.</>,
            ]}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              {field('Channel ID', 'discordChannelId', '123456789012345678')}
              {secret('Bot token', 'discordBotToken', cfg.hasDiscordBotToken, 'From the Bot page')}
              {field('Public key', 'discordPublicKey', '64 characters')}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {field('Channel ID for high-risk requests (optional)', 'discordHighRiskChannelId', 'The channel above')}
              {field('Channel ID for Backenly’s own checks (optional)', 'discordAutonomyChannelId', 'The channel above')}
            </div>
            {canAdminister && <DiscordPeople people={cfg.discordUserMap} onChange={(discordUserMap) => set({ discordUserMap })} />}
          </Platform>

          <div className="px-4 py-4 sm:px-5">
            <h3 className="text-[13.5px] font-medium text-zinc-100">Also post</h3>
            <div className="mt-1 divide-y divide-white/[0.06]">
              {toggle('Quota warnings', 'At 80% and 100% of a monthly quota.', 'alertQuotaWarnings')}
              {toggle('Deploys', 'When a new version goes live.', 'alertDeploys')}
              {toggle('Digest', 'Changes, versions, findings and what is waiting, counted.', 'digestEnabled')}
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
              <fieldset disabled={locked} className="flex flex-wrap items-center gap-3 disabled:opacity-50">
                <Segmented
                  label="How often the digest is posted"
                  value={cfg.digestFrequency}
                  onChange={(digestFrequency) => set({ digestFrequency })}
                  options={[{ value: 'weekly', label: 'Weekly' }, { value: 'daily', label: 'Daily' }]}
                />
                {cfg.lastDigestSentAt && (
                  <span className="text-[12.5px] leading-[18px] text-faint">Last sent {new Date(cfg.lastDigestSentAt).toLocaleDateString()}</span>
                )}
              </fieldset>
              {canAdminister && (
                <KitButton
                  size="sm"
                  icon={Send}
                  loading={busy === 'digest'}
                  disabled={busy !== null || (!cfg.slackEnabled && !cfg.discordEnabled)}
                  onClick={async () => {
                    if (await ask('digest', 'POST', { action: 'send_digest' }, 'Digest sent.')) set({ lastDigestSentAt: new Date().toISOString() })
                  }}
                >
                  Send digest now
                </KitButton>
              )}
            </div>
          </div>

          {canAdminister && (
            <div className="flex flex-wrap items-center justify-end gap-3 px-4 py-3 sm:px-5">
              {said && (said.ok
                ? <p role="status" className="mr-auto text-[12.5px] leading-[18px] text-zinc-300">{said.text}</p>
                : <RefusedLine className="mr-auto">{said.text}</RefusedLine>)}
              <KitButton variant="primary" loading={busy === 'save'} disabled={busy !== null} onClick={() => void save()}>
                Save
              </KitButton>
            </div>
          )}
        </div>
      </Panel>
      {!canAdminister && <p className="mt-[10px] text-[12.5px] leading-[18px] text-faint">Only an owner or admin can change this.</p>}
    </Section>
  )
}

const A = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer" className="text-zinc-200 underline decoration-white/20 underline-offset-2 hover:text-white">
    {children}
  </a>
)
const B = ({ children }: { children: ReactNode }) => <strong className="font-medium text-zinc-200">{children}</strong>
const C = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">{children}</code>
)

/** One platform: its switch, its fields, the address it sends button presses to, and how to set it up. */
function Platform({
  name,
  enabled,
  onEnable,
  locked,
  urlLabel,
  url,
  test,
  steps,
  children,
}: {
  name: string
  enabled: boolean
  onEnable: (on: boolean) => void
  locked: boolean
  urlLabel: string
  url: string
  test: ReactNode
  steps: ReactNode[]
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div className="space-y-4 px-4 py-4 sm:px-5">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-[13.5px] font-medium text-zinc-100">{name}</h3>
        <KitSwitch label={`Post to ${name}`} checked={enabled} onChange={onEnable} disabled={locked} />
      </div>
      {/* min-w-0: a fieldset is otherwise as wide as its longest line, past the panel's edge on a phone. */}
      <fieldset disabled={locked} className="min-w-0 space-y-3">{children}</fieldset>
      <div>
        <p className="mb-1.5 text-[12.5px] font-medium leading-[18px] text-zinc-300">{urlLabel}</p>
        <CopyField value={url} label={`Copy the ${name} URL`} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className={`inline-flex items-center gap-1 rounded text-[12.5px] text-zinc-400 hover:text-zinc-200 ${FOCUS}`}
        >
          <Chevron className="h-3.5 w-3.5" aria-hidden />
          How to set up {name}
        </button>
        {test}
      </div>
      {open && (
        <ol className="list-decimal space-y-1.5 pl-5 text-[12.5px] leading-[19px] text-zinc-400">
          {steps.map((step, i) => <li key={i}>{step}</li>)}
        </ol>
      )}
    </div>
  )
}

/** Discord tells an app no email, so an admin says which Backenly account each person is. */
function DiscordPeople({ people, onChange }: { people: Record<string, string>; onChange: (people: Record<string, string>) => void }) {
  const [id, setId] = useState('')
  const [email, setEmail] = useState('')
  const add = () => {
    onChange({ ...people, [id.trim()]: email.trim().toLowerCase() })
    setId('')
    setEmail('')
  }
  const remove = (gone: string) => onChange(Object.fromEntries(Object.entries(people).filter(([listed]) => listed !== gone)))
  return (
    <div>
      <p className="text-[12.5px] font-medium leading-[18px] text-zinc-300">Who may decide in Discord</p>
      <p className="mb-2 text-[12px] leading-[17px] text-faint">Discord does not share emails, so only the people listed here are recognised.</p>
      {Object.entries(people).map(([listed, account]) => (
        <div key={listed} className="flex items-center justify-between gap-2 text-[12.5px] text-zinc-300">
          <span className="min-w-0 truncate"><span className="font-mono text-[12px]">{listed}</span> is {account}</span>
          <IconButton icon={Trash2} label={`Remove ${account}`} onClick={() => remove(listed)} />
        </div>
      ))}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <KitInput aria-label="Discord user ID" value={id} onChange={(e) => setId(e.target.value)} placeholder="Discord user ID" className="sm:!w-[200px]" />
        <KitInput aria-label="Backenly email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email they sign in to Backenly with" className="sm:!w-[280px]" />
        <KitButton size="md" icon={Plus} disabled={!id.trim() || !email.trim()} onClick={add}>
          Add
        </KitButton>
      </div>
    </div>
  )
}
