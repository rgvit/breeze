/**
 * Human approval inbox bridge for Assist's device-authenticated PAM actions.
 * The request is owned by a device, but approval rows belong only to eligible
 * human technicians. The PAM elevation is the sole source link.
 */
import { and, eq, exists, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { aiToolExecutions, approvalRequests, elevationRequests } from '../db/schema';
import { elevationRiskTierToName } from '@breeze/shared';
import { resolveElevationNoticeAudience } from './pamElevationNotifyQueries';
import { dispatchApprovalPushToTokens, getUserPushTokens, type TaggedPushToken } from './expoPush';

const CLIENT_LABEL = 'Breeze Assist';

export async function fanOutAssistApprovals(args: {
  elevationId: string; orgId: string; deviceId: string; expiresAt: Date;
}): Promise<void> {
  if (args.expiresAt.getTime() <= Date.now()) return;
  // Called only after the org-scoped PAM transaction commits. A lock on the
  // elevation serializes fanout with decisions and duplicate fanout attempts.
  const targets = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [elevation] = await db.select().from(elevationRequests)
      .where(and(
        eq(elevationRequests.id, args.elevationId),
        eq(elevationRequests.orgId, args.orgId),
        eq(elevationRequests.deviceId, args.deviceId),
        eq(elevationRequests.flowType, 'ai_tool_action'),
        eq(elevationRequests.status, 'pending'),
        exists(db.select({ one: sql`1` }).from(aiToolExecutions)
          .where(and(eq(aiToolExecutions.id, elevationRequests.executionId),
            eq(aiToolExecutions.status, 'pending')))),
      )).for('no key update');
    if (!elevation || !elevation.toolName || elevation.riskTier == null) return [];
    const { people } = await resolveElevationNoticeAudience(elevation.orgId, elevation.siteId);
    const actionLabel = 'Assist: ' + elevation.toolName;
    const riskTier = elevationRiskTierToName(elevation.riskTier);
    const pushTargets: Array<{ approvalId: string; actionLabel: string; tokens: TaggedPushToken[] }> = [];
    for (const { id: userId } of people) {
      if (args.expiresAt.getTime() <= Date.now()) break;
      const [existing] = await db.select({ id: approvalRequests.id }).from(approvalRequests)
        .where(and(eq(approvalRequests.userId, userId),
          eq(approvalRequests.elevationRequestId, elevation.id))).limit(1);
      if (existing) continue;
      // Do not copy tool input or send screen/file contents to recipients.
      const [row] = await withDbTransaction(() => db.insert(approvalRequests).values({
        userId,
        elevationRequestId: elevation.id,
        requestingClientLabel: CLIENT_LABEL,
        requestingMachineLabel: elevation.subjectUsername.slice(0, 255),
        actionLabel,
        actionToolName: elevation.toolName!,
        actionArguments: { toolName: elevation.toolName },
        riskTier,
        riskSummary: 'Breeze Assist requested a privileged tool action.',
        status: 'pending',
        isRecursive: false,
        expiresAt: args.expiresAt,
      }).returning({ id: approvalRequests.id })).catch(() => {
        console.error('[PAM-Assist] approval inbox insert failed');
        return [];
      });
      if (!row) continue;
      const tokens = await withDbTransaction(() => getUserPushTokens(userId)).catch(() => {
        console.error('[PAM-Assist] push-token lookup failed');
        return [];
      });
      pushTargets.push({ approvalId: row.id, actionLabel, tokens });
    }
    return pushTargets;
  }));
  // Push does not hold database locks or delay the live Assist approval wait.
  for (const { approvalId, actionLabel, tokens } of targets) {
    if (!tokens.length || args.expiresAt.getTime() <= Date.now()) continue;
    void dispatchApprovalPushToTokens(tokens, {
      approvalId, actionLabel, requestingClientLabel: CLIENT_LABEL,
    }).catch(() => console.error('[PAM-Assist] approval push failed'));
  }
}

/** Retire any undecided inbox entries when the helper's approval wait ends. */
export async function expireAssistApprovalRows(executionId: string): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const rows = await db.select({ id: elevationRequests.id }).from(elevationRequests)
      .where(and(eq(elevationRequests.executionId, executionId),
        eq(elevationRequests.flowType, 'ai_tool_action')))
      .for('no key update');
    for (const { id } of rows) {
      await db.update(approvalRequests).set({ status: 'expired', decidedAt: new Date() })
        .where(and(eq(approvalRequests.elevationRequestId, id),
          eq(approvalRequests.status, 'pending')));
    }
  }));
}
