/**
 * A card Backenly composes for an approval request, as data.
 *
 * A request's card used to be one string: Backenly's sentences, then the
 * agent's own words quoted inside them, then the lines approving applies after
 * "in order:". The Review Queue told them apart by parsing that string
 * (splitting at the first "in order:" and ending the agent's quote at the
 * first closing quotation mark), so an agent's backend_chat message that said
 * "in order:" and six lines of its own filled the card's code block, which
 * shows six lines, and the real lines went behind "Show the full request"; a
 * quotation mark ended the quote early and what followed read as Backenly's.
 * A predicate whose string literal held a newline split into lines of its own.
 *
 * Here each part is its own field, and the Review Queue renders each as what
 * it is, parsing nothing:
 *   prose       Backenly's sentences, never an agent's words;
 *   lines       what approving applies, in order, one entry per statement,
 *               rule or function, each set as code on its own;
 *   given       text the exact call carries that Backenly acts on without
 *               having written it (the description Backenly's model writes a
 *               function from), shown whole and said to be the agent's;
 *   agentWrote  the agent's own words about the request (a backend_chat
 *               message): its case for the call, never part of what runs.
 *
 * The card is stored beside the request's text (agent_approval_requests.card,
 * or the record a regional project keeps in its region) and is part of the
 * digest an approval sends back (lib/mcp/approval-request-bodies.ts), so what
 * runs is what the card showed. A request stored without one (older servers)
 * is rendered from its text, conservatively (shownRequest, below).
 *
 * No server imports: the Review Queue reads this in the browser.
 */

import { BACKENLY_CARDS } from './approval-title'

export interface ApprovalCardGiven {
  /** What the text is, in Backenly's words: "The description Backenly's model writes the code from". */
  label: string
  /** The text exactly as the call carries it. */
  text: string
}

export interface ApprovalCard {
  v: 1
  /** Backenly's sentences: why the request waits and what approving does. */
  prose: string
  /** What introduces `lines`: "These will be applied to production, in order:". */
  linesTitle?: string
  /** What approving applies, in order: one entry per statement, rule or function. */
  lines: string[]
  /** Text the call carries that Backenly acts on, shown whole and said to be the agent's. */
  given?: ApprovalCardGiven[]
  /** The agent's own words about the request: its case for the call, never part of it. */
  agentWrote?: string
}

const isString = (v: unknown): v is string => typeof v === 'string'

/** A stored card, or null when what is stored is not one (a request stored without a card, or a corrupt one). */
export function parseApprovalCard(value: unknown): ApprovalCard | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const c = value as Record<string, unknown>
  if (c.v !== 1 || !isString(c.prose) || !Array.isArray(c.lines) || !c.lines.every(isString)) return null
  if (c.linesTitle !== undefined && !isString(c.linesTitle)) return null
  if (c.agentWrote !== undefined && !isString(c.agentWrote)) return null
  let given: ApprovalCardGiven[] | undefined
  if (c.given !== undefined) {
    if (!Array.isArray(c.given)) return null
    given = []
    for (const g of c.given) {
      if (!g || typeof g !== 'object' || !isString((g as ApprovalCardGiven).label) || !isString((g as ApprovalCardGiven).text)) return null
      given.push({ label: (g as ApprovalCardGiven).label, text: (g as ApprovalCardGiven).text })
    }
  }
  return {
    v: 1,
    prose: c.prose,
    ...(isString(c.linesTitle) ? { linesTitle: c.linesTitle } : {}),
    lines: [...(c.lines as string[])],
    ...(given ? { given } : {}),
    ...(isString(c.agentWrote) ? { agentWrote: c.agentWrote } : {}),
  }
}

/**
 * Everything a card shows a person, as one count of characters: what the
 * longest-card limit is measured on (lib/mcp/approvals.ts CARD_MAX_CHARS).
 */
export function cardLength(card: ApprovalCard): number {
  return (
    card.prose.length +
    (card.linesTitle?.length ?? 0) +
    card.lines.reduce((n, l) => n + l.length + 1, 0) +
    (card.given ?? []).reduce((n, g) => n + g.label.length + g.text.length, 0) +
    (card.agentWrote?.length ?? 0)
  )
}

/** A request as its card shows it: Backenly's words, the lines approving applies, what the call carries, and the agent's words. */
export interface ShownRequest {
  prose: string
  linesTitle: string | null
  lines: string[]
  given: ApprovalCardGiven[]
  agentWords: string
}

/**
 * What a request's card shows. A card Backenly composed is rendered from its
 * fields, so nothing an agent wrote can stand in for Backenly's words or for a
 * line that runs. A request stored as one text by an older server is split only
 * where that text is Backenly's own: a merge and a migration held for review,
 * whose lines are the statements that run. Any other text may hold an agent's
 * words, so none of it is shown as a line that runs: it is the agent's,
 * unchecked, unless Backenly or a restore wrote it.
 *
 * One function for the Review Queue and the cards posted to Slack and Discord
 * (lib/approvals/channels/cards.ts), so neither says more or less than the other.
 */
export function shownRequest(
  a: { tool: string; target: string; message: string; card?: ApprovalCard | null },
  restore: boolean,
  fromBackenly: boolean,
): ShownRequest {
  if (a.card) {
    return {
      prose: a.card.prose,
      linesTitle: a.card.linesTitle ?? null,
      lines: a.card.lines,
      given: a.card.given ?? [],
      agentWords: a.card.agentWrote ?? '',
    }
  }
  if (a.tool === 'merge_branch' || a.tool === 'apply_migration') {
    const { prose, statements } = splitRequest(a.message, a.target)
    return { prose, linesTitle: null, lines: statements, given: [], agentWords: '' }
  }
  const prose = a.message.replace(/^Requested by an agent[^:\n]*:\s*/, '').trim()
  const theirs = !restore && !fromBackenly && (BACKENLY_CARDS.has(a.tool) || (!!prose && prose !== a.target))
  return theirs
    ? { prose: '', linesTitle: null, lines: [], given: [], agentWords: prose }
    : { prose, linesTitle: null, lines: [], given: [], agentWords: '' }
}

/**
 * The text an older server stored for a merge or a held migration, split where
 * it lists what it applies: the sentence that introduces them, and the
 * statements, one per line. Only those texts are split (shownRequest): they
 * hold no words of an agent's. The headline already names the target, so the
 * sentence that repeats it, and the "Requested by an agent over MCP" prefix
 * the facts say again, are left out of the sentence.
 */
function splitRequest(message: string, target: string): { prose: string; statements: string[] } {
  const at = message.search(/in order:\s*\n/)
  let prose = at === -1 ? message : message.slice(0, message.indexOf(':', at) + 1)
  const statements = at === -1
    ? []
    : message.slice(message.indexOf(':', at) + 1).split('\n').map(s => s.trim()).filter(Boolean)
  prose = prose.replace(/^Requested by an agent[^:\n]*:\s*/, '')
  if (statements.length > 0 && prose.startsWith(`${target}.`)) prose = prose.slice(target.length + 1).trim()
  return { prose: prose.trim(), statements }
}
