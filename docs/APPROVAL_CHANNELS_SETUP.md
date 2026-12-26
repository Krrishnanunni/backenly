# Approval channels: Slack and Discord

Backenly can post a project's approval requests to a Slack or Discord channel,
with buttons to decide them there. A button does what the Review Queue does,
through the same code, and asks for the same role. It works on Backenly Cloud,
and on a self-hosted install that Slack or Discord can reach over HTTPS.

Settings are per project: **Settings → Approval channels**. An owner or admin
changes them.

## What is posted

| Message | Buttons | Who can press them |
| --- | --- | --- |
| A call an agent asked to run: a dropped table, a branch merge, a restore | Approve, Reject, Hand over to agent | Admins and owners |
| A repair Backenly holds for a person | Approve, Dismiss, Hand over to agent | Developers and above |
| An architecture change Backenly prepared | None. It is approved on the Autonomy page | |
| Quota warnings, deploys, a daily or weekly digest | None | |

**Hand over to agent** answers with a prompt for your own coding agent, to look
into the request before anyone decides it. It decides nothing.

A card is posted as soon as an agent's call is held, and within a minute when a
repair starts to wait. When many repairs start to wait at once, the first five
get a card and one message counts the rest. What was already waiting when you
turned a channel on is not posted. The Review Queue is the full list, and
`/backenly pending` shows the latest of it.

### What is approved only in the console

A person must be able to read everything an approval runs. Where a chat message
cannot show it, the card has no approve button and says why:

- the statements are too long for one message;
- it puts code into production;
- it carries text your agent wrote that Backenly acts on, such as the
  description a function is written from;
- its result can hold a credential, which is shown once, to the person who
  approves it;
- the repair was written by AI for that one finding;
- the project's data is kept in another region. Its cards say only what kind of
  request waits, and its command answers carry only counts and links.

If a request changes after its card was posted, pressing Approve runs nothing
and says so.

## Who can decide

- **Slack:** the Backenly account with the email Slack has for the person. Only
  members of the workspace the app is installed in are recognised, not people
  who share the channel through Slack Connect.
- **Discord:** only the people listed under **Who may decide in Discord**.
  Discord does not tell an app anyone's email, so an admin says which Backenly
  account each Discord user is.

Everyone in a channel can read its cards and use `/backenly` in it, so use a
private channel. The channel sees who decided and whether it ran. The result
itself goes only to the person who approved it.

The bot tokens and the signing secret are stored encrypted and never sent back
to the browser. Someone who has your Slack app's signing secret can sign a
press as anyone in the workspace, so regenerate it when a person who could read
it leaves, and save the new one here.

## Slack

1. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New
   App**, **From scratch**, and pick your workspace.
2. Under **OAuth & Permissions**, add these bot token scopes:
   - `chat:write`, to post cards;
   - `users:read` and `users:read.email`, to know who pressed a button.
3. Install the app to the workspace and copy the **Bot User OAuth Token**
   (`xoxb-...`).
4. Under **Basic Information**, copy the **Signing Secret**.
5. In Slack, invite the app to the channel with `/invite`. The channel ID, such
   as `C0123456789`, is at the end of the channel's details.
6. In Backenly, fill in the channel ID, the bot token and the signing secret,
   turn Slack on and save.
7. Under **Interactivity & Shortcuts**, turn interactivity on and paste the
   **Request URL** Backenly shows:
   `https://<your-backenly>/api/integrations/approvals/slack`
8. To use `/backenly`, open **Slash Commands**, choose **Create New Command**,
   and enter `/backenly` with the same Request URL. A usage hint such as
   `pending | status | history | branches` helps. If Slack asks you to
   reinstall the app, do.
9. Send a test card and press its button. The answer says which Backenly
   account you are.

## Discord

1. In the [Discord Developer Portal](https://discord.com/developers/applications),
   create an application. On **General Information**, copy the **Application ID**
   and the **Public Key**.
2. Under **Bot**, choose **Reset Token** and copy the token. No privileged
   intents are needed.
3. Under **OAuth2 → URL Generator**, choose the scope `bot` and the permissions
   **View Channels**, **Send Messages** and **Embed Links**. Open the URL it
   makes and add the bot to your server.
4. In Discord, turn on **User Settings → Advanced → Developer Mode**.
   Right-click the text channel, not the server, and choose **Copy Channel ID**.
5. In Backenly, fill in the channel ID, the bot token and the public key, turn
   Discord on and save. Do this before the next step: Discord checks the address
   as soon as you save it there, and Backenly needs the public key to answer.
6. Back on **General Information**, paste the **Interactions Endpoint URL**
   Backenly shows and save:
   `https://<your-backenly>/api/integrations/approvals/discord/<project-id>`
7. List who may decide: right-click the person, choose **Copy User ID**, and add
   it in Backenly with the email they sign in to Backenly with.
8. Send a test card and press its button.

### `/backenly` in Discord

Discord registers commands over its API only. Send this once, with your
application ID and bot token:

```bash
curl -X POST "https://discord.com/api/v10/applications/<APPLICATION_ID>/commands" \
  -H "Authorization: Bot <BOT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "backenly",
    "type": 1,
    "description": "What is waiting in Backenly, and what changed",
    "options": [
      { "type": 1, "name": "pending", "description": "What is waiting for approval" },
      { "type": 1, "name": "status", "description": "Approvals, findings, the live version and branches, counted" },
      { "type": 1, "name": "history", "description": "The latest changes" },
      { "type": 1, "name": "branches", "description": "Preview branches" }
    ]
  }'
```

## `/backenly`

| Command | Answers with |
| --- | --- |
| `/backenly pending` | What is waiting for approval |
| `/backenly status` | Approvals, findings, the live version and branches, counted |
| `/backenly history` | The latest changes |
| `/backenly branches` | Preview branches |

Only the person who typed it sees the answer. It covers every project of the
account that posts to that channel with the same app. The commands read and
never decide.

## Several channels, several projects

- A request that is hard to reverse, and a critical finding, go to the
  high-risk channel when one is set. Backenly's own findings and quota warnings
  go to the channel for its own checks when one is set. Everything else, and
  anything without a channel of its own, goes to the main one.
- One app can serve several projects. Save the same token and secret in each.
  Slack's address is the same for all of them. For Discord, use the address of
  any one of them.

## When something does not work

- **Discord says `Unknown Channel`:** the ID is the server's and not the text
  channel's, or the bot cannot see the channel. In a private channel, give the
  bot's role **View Channel** and **Send Messages**.
- **Discord does not accept the endpoint URL:** save the public key and turn
  Discord on in Backenly first. The address must be reachable from the internet.
- **Slack says `not_in_channel` or `channel_not_found`:** invite the app to the
  channel, and check that the ID is the channel's.
- **Slack says `missing_scope`:** add the scope, install the app again and save
  the new bot token.
- **Cards have no link to the console:** Slack and Discord refuse a message that
  links to an address that is not public, so a console on `localhost` is left
  out. Set `NEXT_PUBLIC_APP_URL` to the console's public address.
