/**
 * A PERSON'S DECISION ON A FINDING, WHICHEVER DOOR IT CAME THROUGH
 * ================================================================
 * The Review Queue decides a finding (POST /api/projects/[id]/health/approve
 * and POST /api/projects/[id]/health), and so does a button on a card in Slack
 * or Discord (lib/approvals/channels/decide.ts). Both run these functions, so a
 * decision made from chat leaves exactly what one made in the console leaves:
 * the approval on record before anything runs, the finding's fixed state with
 * what undoes it, the statements that ran, the Memory timeline, the history.
 *
 * Each returns the status and body its route answers with. Who may decide is
 * the caller's to check first: DEVELOPER, the floor of both routes.
 */

import { prisma } from '@/lib/db/prisma'
import { isEvolutionApprovalFinding } from '@/lib/core/types'
import { executeApprovedFix } from '@/lib/core/auto-fix-engine'
import { quotedError, quotesKeptHere, recordedResultMessage, recordedStatements } from '@/lib/data-plane/residency'
import type { RecordedStatement } from '@/lib/execution/sql-recorder'
import { heldActionRecord } from '@/lib/operational-memory/held-action-targets'
import { resolvePendingActionMemory } from '@/lib/operational-memory/ledger'

export interface FindingDecision {
  status: number
  body: Record<string, unknown>
}

/**
 * Whether Backenly's diagnosis of a finding was right, as the person's decision
 * says: approving its fix accepts it, dismissing the finding rejects it.
 * Not awaited: it is a precision receipt, never part of the decision.
 */
function recordDiagnosisOutcome(
  projectId: string,
  finding: { id: string; type: string; details: unknown },
  outcome: 'accepted' | 'rejected',
): void {
  const diagnosis = ((finding.details ?? {}) as Record<string, unknown>).diagnosis as
    | { confidence?: string; model?: string }
    | undefined
  if (!diagnosis) return
  prisma.auditLog.create({
    data: {
      projectId,
      action: 'AUTONOMY_DIAGNOSIS_OUTCOME',
      type: 'autonomy',
      details: JSON.stringify({
        findingId: finding.id,
        findingType: finding.type,
        outcome,
        confidence: diagnosis.confidence ?? null,
        model: diagnosis.model ?? null,
        at: new Date().toISOString(),
      }),
      timestamp: new Date(),
    },
  }).catch(() => {})
}

/** Approve a finding's fix and run it. */
export async function approveFinding(input: {
  projectId: string
  findingId: string
  user: { userId: string; email: string }
}): Promise<FindingDecision> {
  const { projectId, findingId, user } = input

  // Fetch and validate the finding belongs to this project. Status is checked
  // separately so approving from a second surface (dashboard Backend health vs
  // Review Queue) or a stale tab reports what actually happened instead of a
  // confusing 404.
  const finding = await prisma.healthFinding.findFirst({
    where: { id: findingId, projectId },
  })

  if (!finding) {
    return { status: 404, body: { success: false, error: 'Finding not found' } }
  }

  if (isEvolutionApprovalFinding(finding.type)) {
    return {
      status: 409,
      body: {
        success: false,
        error: 'This is an architecture change awaiting approval. Approve it from the approval queue on the Autonomy page, which binds your consent to the exact version Backenly rehearsed.',
      },
    }
  }

  if (finding.status === 'auto_fixed') {
    // Already applied — by autonomy, or by the same approval fired from the
    // other surface. Idempotent success, nothing to redo.
    return {
      status: 200,
      body: {
        success: true,
        message: 'Already applied — this fix was completed. Nothing left to do.',
        findingId,
        alreadyApplied: true,
      },
    }
  }

  if (finding.status === 'dismissed') {
    // 410, not 409 — clients auto-retry 409 (lock contention); a dismissed
    // finding will never become approvable by waiting.
    return {
      status: 410,
      body: { success: false, error: 'This finding was dismissed. Re-scan if you want it re-evaluated.' },
    }
  }

  // Record the approval decision before touching anything
  await prisma.auditLog.create({
    data: {
      projectId,
      userId: user.userId,
      userEmail: user.email,
      action: 'HEALTH_FIX_APPROVED',
      type: 'health',
      details: JSON.stringify({ findingId, findingType: finding.type }),
      timestamp: new Date(),
    },
  })

  // Diagnosis precision receipt: when this finding carried an autonomous
  // diagnosis (escalation-diagnosis.ts), approving its fix is the "accepted"
  // outcome. The "rejected" side is recorded on dismissal (dismissFinding).
  recordDiagnosisOutcome(projectId, finding, 'accepted')

  // Execute the fix (bypasses the classification gate — user already approved)
  const result = await executeApprovedFix(findingId, projectId)

  // The approver reads the outcome in full in this response. What is stored
  // keeps an executor's or PostgreSQL's words only as an error code for a
  // project kept in another region (lib/data-plane/residency.ts).
  const quote = await quotesKeptHere(projectId)

  if (!result.success) {
    // Approval recorded but execution failed — leave as pending_approval
    await prisma.auditLog.create({
      data: {
        projectId,
        userId: user.userId,
        userEmail: user.email,
        action: 'HEALTH_FIX_EXECUTION_FAILED',
        type: 'health',
        details: JSON.stringify({ findingId, findingType: finding.type, error: quotedError(result.message, quote) }),
        timestamp: new Date(),
      },
    })

    // Classify the error so the dashboard can show the right status code and
    // the user gets a helpful next-step rather than a 500.
    const lower = (result.message ?? '').toLowerCase()
    const isLockContention =
      lower.includes('in progress') ||
      lower.includes('another auto-fix') ||
      lower.includes('try again')
    // A repair that ran and said why it could not apply is an answer, not a
    // server fault. The workflow repair's report ("Needs your action: …") was
    // missing here, so an approval it could not complete was counted as a 500.
    const needsUserAction =
      lower.includes('needs your manual review') ||
      lower.includes('needs your api key') ||
      lower.includes('needs your action')

    // 503: the project's region, which keeps what a held action replays, could
    // not be reached, so nothing ran. 409 with EXISTING_ROWS: rows already in
    // the table break the rule (23503, 23505, 23514), nothing changed, and only
    // a change to those rows can help, so the page must not retry it.
    if (result.refusedByRows) {
      return { status: 409, body: { success: false, error: result.message, code: 'EXISTING_ROWS' } }
    }
    // 422 with the executor's code: the fix cannot be made as things are (a
    // foreign key between a text column and a uuid key, say). Nothing ran
    // wrong and nothing changed, and asking again gets the same answer, so
    // the page shows the reason and does not retry. It used to be a 500.
    if (result.cannotApply) {
      return { status: 422, body: { success: false, error: result.message, code: result.cannotApply } }
    }
    const status = result.regionUnavailable ? 503 : isLockContention ? 409 : needsUserAction ? 422 : 500
    return { status, body: { success: false, error: result.message } }
  }

  // Persist the fixed state + rollback payload
  const details = (finding.details ?? {}) as Record<string, unknown>
  // What the records keep of the run (lib/data-plane/residency.ts). A held
  // action's result can carry a value its approver is shown once, in this
  // response (ROTATE_KEY's new key), so its records say only that it ran.
  const keep = { quote, held: finding.type === 'ai_action_pending' }
  const action = typeof details.executorAction === 'string' ? details.executorAction : finding.type
  await prisma.healthFinding.update({
    where: { id: findingId },
    data: {
      status: 'auto_fixed',
      autoFixed: true,
      fixAppliedAt: new Date(),
      details: {
        ...details,
        rollbackData: {
          ...(result.rollbackData ?? {}),
          approvedBy: user.userId,
          approvedByEmail: user.email,
          approvedAt: new Date().toISOString(),
        },
      },
    },
  })

  await prisma.auditLog.create({
    data: {
      projectId,
      userId: user.userId,
      userEmail: user.email,
      action: 'HEALTH_FIX_EXECUTED',
      type: 'health',
      details: JSON.stringify({
        findingId,
        findingType: finding.type,
        message: recordedResultMessage(result.message, action, keep),
        snapshotId: result.snapshotId ?? null,
        // The statements the approved fix actually ran, captured at the driver
        // (lib/execution/sql-recorder.ts), without their bound values for a held
        // action or a project kept in another region (lib/data-plane/residency.ts).
        // The audit row outlives the finding, so the record of what was executed
        // belongs here as well as in finding.details.rollbackData.
        statements: recordedStatements(
          ((result.rollbackData as Record<string, unknown> | undefined)?.statements ?? []) as RecordedStatement[],
          keep,
        ),
        // Drives the ledger copy: only 'confirmed' may claim re-verification.
        verification: result.verification ?? 'unverified',
        // Only 'ran' may claim nothing else broke.
        regressionCheck: result.regressionCheck ?? 'unavailable',
      }),
      timestamp: new Date(),
    },
  })

  // Reconcile the Memory timeline: flip the paired 'proposed' event to 'applied'
  // and record the human approval so the operational ledger reflects reality.
  await resolvePendingActionMemory({
    projectId,
    finding,
    decision: 'approved',
    actorId: user.userId,
  })

  // Record the resolution in fix history NOW — at the moment the user actually
  // approved and the fix actually ran. The observer used to write this at
  // detection time for pending_approval findings, fabricating "User resolved"
  // activity for actions that never happened; it no longer does.
  try {
    const { writeFixHistory, buildResolutionText } = await import('@/lib/memory/fix-history')
    await writeFixHistory(projectId, {
      findingType: finding.type as any,
      findingSeverity: finding.severity as any,
      status: 'auto_fixed',
      // A held action's target and arguments stay out of the history of a
      // project kept in another region (lib/operational-memory/held-action-targets.ts).
      details: quote || finding.type !== 'ai_action_pending' ? details : heldActionRecord(details),
      resolution: buildResolutionText(finding.type as any, details, false),
      automatic: false,
      findingId,
    })
  } catch { /* non-fatal — the audit log above is the durable record */ }

  return {
    status: 200,
    body: {
      success: true,
      message: result.message,
      findingId,
      snapshotId: result.snapshotId ?? null,
    },
  }
}

/** Dismiss a finding: a person's decision, which later scans keep. */
export async function dismissFinding(input: {
  projectId: string
  findingId: string
  userId: string
}): Promise<FindingDecision> {
  const { projectId, findingId, userId } = input
  const finding = await prisma.healthFinding.findFirst({
    where: { id: findingId, projectId },
    select: { id: true, type: true, severity: true, details: true },
  })

  if (!finding) {
    return { status: 404, body: { error: 'Finding not found' } }
  }

  // Declining an architecture change is a decision Backenly remembers, and
  // it is made where approving it is: POST /architecture { action: 'dismiss' },
  // at the same role floor. This one's floor is lower.
  if (isEvolutionApprovalFinding(finding.type)) {
    return {
      status: 409,
      body: { error: 'Architecture changes are decided on the Autonomy page, by an organization admin.' },
    }
  }

  const details = (finding.details ?? {}) as Record<string, unknown>
  // The time is recorded so the closure can be told apart from a repair
  // (lib/autonomy/resolution.ts) and placed on a timeline; who and when
  // mark it a person's decision, which later scans keep
  // (lib/core/finding-decisions.ts).
  const { dismissalStamp } = await import('@/lib/core/finding-decisions')
  const dismissed = { status: 'dismissed', details: { ...details, ...dismissalStamp(userId) } as any }
  await prisma.healthFinding.update({ where: { id: findingId }, data: dismissed })

  // Keep the Memory timeline in step with the Review-Queue decision so a
  // change the user acted on never lingers as "proposed" in the ledger.
  await resolvePendingActionMemory({
    projectId,
    finding,
    decision: 'dismissed',
  })

  // Tier-B diagnosis precision receipt: if this finding carried an autonomous
  // diagnosis (escalation-diagnosis.ts), record that the human dismissed it.
  recordDiagnosisOutcome(projectId, finding, 'rejected')

  return { status: 200, body: { success: true } }
}
