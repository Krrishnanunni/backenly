export const dynamic = 'force-dynamic'

/**
 * HEALTH APPROVE / ROLLBACK
 * =========================
 * Pillar 4.3 — Approval queue endpoint
 * Pillar 4.4 — One-click rollback for every auto-fix
 *
 * POST   /api/projects/[id]/health/approve
 *   Body: { findingId: string }
 *   Executes the fix for a pending_approval finding with full audit trail.
 *
 * DELETE /api/projects/[id]/health/approve?findingId=<id>[&confirm=true]
 *   Reverts an auto_fixed finding to its recorded PRE-fix state via
 *   revertAutoFix (the engine owns the undo contract; this route only owns
 *   status transitions + audit). RLS-undo (a protection removal) returns 409
 *   requiresConfirmation until called with confirm=true.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { prisma } from '@/lib/db/prisma'
import { recordedChanges, revertAutoFix } from '@/lib/core/auto-fix-engine'
import { approveFinding } from '@/lib/core/finding-approval'

// ── POST — approve and execute ────────────────────────────────────────────────

export const POST = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  // DEVELOPER: approving a finding executes its repair against the live
  // backend, the same floor the proposals approve route already enforces.
  if (!(await canWriteProject(user.userId, projectId))) {
    return NextResponse.json(
      { success: false, error: 'Project not found or access denied', code: 'PROJECT_ROLE_INSUFFICIENT' },
      { status: 403 },
    )
  }

  let body: { findingId?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 })
  }

  const { findingId } = body
  if (!findingId) {
    return NextResponse.json({ success: false, error: 'findingId is required' }, { status: 400 })
  }

  // The decision itself is shared with the approval channels in Slack and
  // Discord (lib/core/finding-approval.ts), so approving from chat checks,
  // runs and records what approving here does.
  const { status, body: answer } = await approveFinding({ projectId, findingId, user })
  return NextResponse.json(answer, { status })
})

// ── DELETE — rollback an auto-fixed finding ───────────────────────────────────

export const DELETE = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  // DEVELOPER: reverting an applied fix changes the live backend too.
  if (!(await canWriteProject(user.userId, projectId))) {
    return NextResponse.json(
      { success: false, error: 'Project not found or access denied', code: 'PROJECT_ROLE_INSUFFICIENT' },
      { status: 403 },
    )
  }

  const { searchParams } = new URL(req.url)
  const findingId = searchParams.get('findingId')
  const confirmed = searchParams.get('confirm') === 'true'

  if (!findingId) {
    return NextResponse.json({ success: false, error: 'findingId query param is required' }, { status: 400 })
  }

  const finding = await prisma.healthFinding.findFirst({
    where: { id: findingId, projectId, status: 'auto_fixed' },
  })

  if (!finding) {
    return NextResponse.json(
      { success: false, error: 'Finding not found or not in auto_fixed state' },
      { status: 404 },
    )
  }

  // Undoing a fix that changed the schema, or that recorded governed changes,
  // restores the state before those changes, which takes admin rights, as
  // Restore previous state on History does. revertAutoFix undoes recorded
  // changes whether or not the fix was marked schema-touching, so the gate
  // reads both.
  const rollbackData = ((finding.details ?? {}) as { rollbackData?: Record<string, unknown> }).rollbackData ?? {}
  const restoresGovernedChanges = rollbackData.schemaTouching === true || recordedChanges(rollbackData)
  if (restoresGovernedChanges && !(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json(
      { success: false, error: 'Only a project admin can undo this fix: it restores the state before the changes it made.', code: 'PROJECT_ROLE_INSUFFICIENT' },
      { status: 403 },
    )
  }

  // The engine owns the undo contract: pre-fix snapshot revert (indexes, FK
  // constraints, RLS policies, triggers), metadata inverses, RLS confirm gate,
  // and the honest refusal for legacy fixes recorded before the contract.
  const result = await revertAutoFix(findingId, projectId, { confirmed })

  if (!result.success) {
    return NextResponse.json(
      {
        success: false,
        error: result.message,
        requiresConfirmation: result.requiresConfirmation ?? false,
      },
      { status: result.requiresConfirmation ? 409 : 400 },
    )
  }

  // Reset the finding to open so the next health cycle re-detects it
  const details = (finding.details ?? {}) as Record<string, unknown>
  const { rollbackData: _removed, ...remainingDetails } = details as any
  await prisma.healthFinding.update({
    where: { id: findingId },
    data: {
      status: 'open',
      autoFixed: false,
      fixAppliedAt: null,
      details: {
        ...remainingDetails,
        rolledBackAt: new Date().toISOString(),
        rolledBackBy: user.userId,
      },
    },
  })

  await prisma.auditLog.create({
    data: {
      projectId,
      userId: user.userId,
      userEmail: user.email,
      action: 'HEALTH_FIX_ROLLED_BACK',
      type: 'health',
      details: JSON.stringify({
        findingId,
        findingType: finding.type,
        appliedSteps: result.appliedSteps ?? 0,
        message: result.message,
      }),
      timestamp: new Date(),
    },
  })

  return NextResponse.json({ success: true, message: result.message, findingId })
})
