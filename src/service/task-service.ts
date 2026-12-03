"use server";

import prisma from "@/service/db";
import { formatTime } from "@/lib/formatTime";
import { TASK_RULES } from "@/constants/taskRules";
import { Prisma, type Role, type Task, type State } from "@prisma/client";
import { ASSIGN_TASKS, USER_FETCH_TASKS } from "@/constants/config";
import { getNumberOfAssignedTask } from "@/model/action";
import {
  applyTaskTransitionToProgressCache,
  computeTaskProgressContribution,
  toTaskProgressSnapshot,
  type UserProgressStats,
} from "@/lib/user-progress-cache";
import { sendSlackMessage } from "@/lib/slack";
import { inProgressReleaseFilters } from "@/lib/release-in-progress-assignments";

export type TranscriptMarks = {
  by: "REVIEWER" | "FINAL_REVIEWER";
  text: string;
  ranges: { start: number; end: number }[];
};

type TaskListItem = {
  id: number;
  group_id: number;
  state: State;
  inference_transcript: string | null;
  transcript: string | null;
  reviewed_transcript: string | null;
  final_transcript: string | null;
  transcript_marks: TranscriptMarks | null;
  is_resubmission: boolean;
  file_name: string;
  url: string;
  transcriber_id?: number | null;
  reviewer_id?: number | null;
  final_reviewer_id?: number | null;
  transcriber: { name: string } | null;
  reviewer: { name: string } | null;
};

const taskListSelect = {
  id: true,
  group_id: true,
  state: true,
  inference_transcript: true,
  transcript: true,
  reviewed_transcript: true,
  final_transcript: true,
  transcript_marks: true,
  is_resubmission: true,
  file_name: true,
  url: true,
  transcriber: { select: { name: true } },
  reviewer: { select: { name: true } },
} as const;

function normalizeTranscriptMarks(
  marks: unknown,
  transcript: string,
  role: Role
): TranscriptMarks | null {
  if (!marks || typeof marks !== "object") return null;
  const raw = marks as Partial<TranscriptMarks>;
  if (!Array.isArray(raw.ranges) || raw.ranges.length === 0) return null;
  const text = typeof raw.text === "string" ? raw.text : transcript;
  if (text !== transcript) return null;
  const len = text.length;
  const ranges = raw.ranges
    .map((r) => ({
      start: Math.max(0, Math.min(len, Number(r?.start) || 0)),
      end: Math.max(0, Math.min(len, Number(r?.end) || 0)),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  if (ranges.length === 0) return null;
  const by =
    role === "FINAL_REVIEWER"
      ? "FINAL_REVIEWER"
      : role === "REVIEWER"
        ? "REVIEWER"
        : null;
  if (!by) return null;
  return { by, text, ranges };
}

// // count user’s assigned but pending tasks (currently unused)
// export const getNumberOfPendingTasks = async ({
//   userId,
//   groupId,
//   role,
// }: {
//   userId: number;
//   role: Role;
//   groupId: number;
// }) => {
//   const { workingState, transcriptField, idField } = TASK_RULES[role];
//   const cacheKey = `pending:${userId}:${groupId}:${role}`;
//   const cached = getCache<number>(cacheKey);
//   if (typeof cached === "number") return cached;
//
//   const count = await prisma.task.count({
//    where: {
//       group_id: groupId,
//       state: workingState,
//       [idField]: userId,
//       [transcriptField]: null,
//       //   OR: [{ [transcriptField]: null }, { [transcriptField]: "" }],
//     },
//   });
//   // 3s TTL
//   setCache(cacheKey, count, 3000);
//   return count;
// };

export const getCompletedTaskCount = async ({
  userId,
  role,
  groupId,
}: {
  userId: number;
  role: Role;
  groupId: number;
}) => {
  const { completedStates, idField } = TASK_RULES[role];
  const statesArray = Array.isArray(completedStates) ? completedStates : [completedStates];

  return prisma.task.count({
    where: {
      [idField]: userId,
      group_id: groupId,
      state: { in: statesArray },
    },
  });
};

function sourceUserFilter(
  role: Role,
  sourceUserId?: number | null
): Record<string, number> {
  if (!sourceUserId) return {};
  if (role === "REVIEWER") return { transcriber_id: sourceUserId };
  if (role === "FINAL_REVIEWER") return { reviewer_id: sourceUserId };
  return {};
}

export type AssignOption = {
  id: number;
  name: string;
  availableCount: number;
};

/** Upstream users in the group with unassigned tasks ready for this role. */
export const getAssignOptions = async ({
  groupId,
  role,
  userId,
}: {
  groupId: number;
  role: Role;
  userId: number;
}): Promise<AssignOption[]> => {
  if (role !== "REVIEWER" && role !== "FINAL_REVIEWER") return [];

  const { workingState, idField } = TASK_RULES[role];
  const upstreamRole = role === "REVIEWER" ? "TRANSCRIBER" : "REVIEWER";
  const upstreamField =
    role === "REVIEWER" ? "transcriber_id" : "reviewer_id";

  const users = await prisma.user.findMany({
    where: { group_id: groupId, role: upstreamRole },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  const userIds = users.map((u) => u.id);
  if (userIds.length === 0) return [];

  const groupCounts = await prisma.task.groupBy({
    by: [upstreamField as 'transcriber_id' | 'reviewer_id'],
    where: {
      group_id: groupId,
      state: workingState,
      OR: [
        { [idField]: null },
        { [idField]: userId }
      ],
      [upstreamField]: { in: userIds },
    },
    _count: { _all: true },
  });

  const countMap = new Map();
  groupCounts.forEach((g: any) => {
    if (g[upstreamField]) {
      countMap.set(g[upstreamField], g._count._all);
    }
  });

  return users
    .map((u) => ({
      id: u.id,
      name: u.name,
      availableCount: countMap.get(u.id) || 0,
    }))
    .filter((opt) => opt.availableCount > 0);
};

// fetch tasks
export const getTasks = async ({
  userId,
  groupId,
  role,
  sourceUserId,
  limit,
}: {
  groupId: number;
  userId: number;
  role: Role;
  sourceUserId?: number | null;
  limit?: number;
}): Promise<TaskListItem[]> => {
  const { workingState, idField } = TASK_RULES[role];
  // Respect explicit Load limit (was hard-capped at USER_FETCH_TASKS=20).
  const fetchTake = limit !== undefined && limit > 0 ? limit : USER_FETCH_TASKS;
  const sourceFilter = sourceUserFilter(role, sourceUserId);

  // Fetch existing tasks; if none, assign and refetch.
  let tasks = (await prisma.task.findMany({
    where: { group_id: groupId, state: workingState, [idField]: userId, ...sourceFilter },
    orderBy: { id: "asc" },
    take: fetchTake,
    select: taskListSelect,
  })) as unknown as TaskListItem[];

  if (tasks.length === 0) {
    await assignTasksToUser({ groupId, userId, role, sourceUserId, limit });
    tasks = (await prisma.task.findMany({
      where: { group_id: groupId, state: workingState, [idField]: userId, ...sourceFilter },
      orderBy: { id: "asc" },
      take: fetchTake,
      select: taskListSelect,
    })) as unknown as TaskListItem[];
  }

  return tasks;
};

type AssignedTaskRow = {
  id: number;
  state: State;
  group_id: number;
  transcriber_id: number | null;
  reviewer_id: number | null;
  final_reviewer_id: number | null;
};

export const assignTasksToUser = async ({
  userId,
  groupId,
  role,
  sourceUserId,
  limit,
}: {
  groupId: number;
  userId: number;
  role: Role;
  sourceUserId?: number | null;
  limit?: number;
}): Promise<AssignedTaskRow[]> => {
  const { workingState, idField } = TASK_RULES[role];
  const take = Math.max(1, limit ?? ASSIGN_TASKS);
  const sourceFilter = sourceUserFilter(role, sourceUserId);
  const [sourceColumn, sourceId] = Object.entries(sourceFilter)[0] ?? [];

  // Column names and the state come from TASK_RULES, never from the request.
  // The state must be inlined as a literal: the partial "unassigned queue"
  // indexes only match when the planner can see the state value.
  const idColumn = Prisma.raw(`"${idField}"`);
  const stateLiteral = Prisma.raw(`'${workingState}'::"State"`);
  const sourceClause =
    sourceColumn && sourceId != null
      ? Prisma.sql`AND ${Prisma.raw(`"${sourceColumn}"`)} = ${sourceId}`
      : Prisma.empty;
  const unassigned = Prisma.sql`
    group_id = ${groupId}
    AND state = ${stateLiteral}
    AND ${idColumn} IS NULL
    ${sourceClause}`;

  // One statement: SKIP LOCKED lets concurrent refills in the same group take
  // disjoint tasks instead of overwriting each other's assignment.
  // The `id >=` bound keeps this fast even if the planner walks Task_pkey:
  // unassigned rows sit near the end of the table, and without the bound that
  // scan filters hundreds of thousands of rows to find the first one.
  const assigned = await prisma.$queryRaw<AssignedTaskRow[]>`
    UPDATE "Task" SET ${idColumn} = ${userId}
    WHERE id IN (
      SELECT id FROM "Task"
      WHERE ${unassigned}
        AND id >= (SELECT min(id) FROM "Task" WHERE ${unassigned})
      ORDER BY id
      LIMIT ${take}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, state, group_id, transcriber_id, reviewer_id, final_reviewer_id
  `;

  // [Reason] Assignment changes total assigned counts for reviewer/final reviewer caches
  for (const task of assigned) {
    applyTaskTransitionToProgressCache(
      toTaskProgressSnapshot({ ...task, [idField]: null }),
      toTaskProgressSnapshot(task)
    );
  }

  return assigned;
};

type TaskReleaseRow = {
  id: number;
  state: State;
  group_id: number;
  transcriber_id: number | null;
  reviewer_id: number | null;
  final_reviewer_id: number | null;
};

/** Clear in-progress assignee slots for a user in a group (admin group/role change). */
export async function releaseInProgressAssignmentsForUser(
  {
    userId,
    groupId,
  }: {
    userId: number;
    groupId: number;
  },
  tx?: Prisma.TransactionClient
): Promise<{ releasedCount: number }> {
  const client = tx ?? prisma;

  const tasks = await client.task.findMany({
    where: { OR: inProgressReleaseFilters(userId, groupId) },
    select: {
      id: true,
      state: true,
      group_id: true,
      transcriber_id: true,
      reviewer_id: true,
      final_reviewer_id: true,
    },
  });

  const roles: Role[] = ["TRANSCRIBER", "REVIEWER", "FINAL_REVIEWER"];
  for (const role of roles) {
    const { workingState, idField } = TASK_RULES[role];
    const matching = tasks.filter(
      (t: TaskReleaseRow) =>
        t.state === workingState &&
        t[idField as keyof TaskReleaseRow] === userId
    );
    if (matching.length === 0) continue;

    await client.task.updateMany({
      where: { id: { in: matching.map((t) => t.id) } },
      data: { [idField]: null },
    });

    for (const task of matching) {
      const before = toTaskProgressSnapshot(task);
      const after = toTaskProgressSnapshot({ ...task, [idField]: null });
      applyTaskTransitionToProgressCache(before, after);
    }
  }

  return { releasedCount: tasks.length };
}

// state change (data-driven)
export type TaskActionType = "submit" | "reject" | "save" | "trash" | "assign";
export const changeTaskState = ({
  task,
  role,
  action,
}: {
  task: Task;
  role: Role;
  action: TaskActionType;
}) => {
  const rules = TASK_RULES[role];

  switch (action) {
    case "assign":
    case "save":
      return { ...task, state: rules.workingState };
    case "submit":
      return { ...task, state: rules.submitState };
    case "reject":
      return { ...task, state: rules.rejectState };
    case "trash":
      return { ...task, state: rules.trashState };
    default:
      return task;
  }
};

// update DB with new state + transcript
export const updateTask = async (
  action: TaskActionType,
  id: number,
  transcript: string,
  task: Task,
  role: Role,
  currentTime: string,
  transcriptMarks?: TranscriptMarks | null,
  actor?: { id: number; groupId: number }
) => {
  const rules = TASK_RULES[role];
  const changedState = await changeTaskState({ task, role, action });
  // console.log({ rules, changedState, action, id, transcript, task, role, currentTime })
  let duration: string | null = null;

  if (["submitted", "accepted", "finalised"].includes(changedState.state)) {
    const startTime = Date.parse(currentTime);
    const endTime = Date.now();
    duration = formatTime(endTime - startTime);
  }

  // [Reason] Load authoritative pre-update snapshot for progress cache deltas
  const beforeTask = await prisma.task.findUnique({
    where: { id },
    select: {
      state: true,
      group_id: true,
      transcriber_id: true,
      reviewer_id: true,
      final_reviewer_id: true,
    },
  });

  // Use DB ids — client task payloads may omit reviewer_id / final_reviewer_id
  const existing = beforeTask;

  // decide which fields to update
  let data: any = { state: changedState.state };

  switch (role) {
    case "TRANSCRIBER": {
      // reviewer_id still set after a reject → this submit is a resubmission
      const isResubmission =
        action === "submit" && Boolean(existing?.reviewer_id);
      data = {
        ...data,
        transcript: transcript,
        reviewed_transcript: null,
        final_transcript: null,
        transcript_marks: null,
        is_resubmission: isResubmission,
        ...([rules.submitState, rules.trashState].includes(changedState.state)
          ? { submitted_at: new Date() }
          : {}),
        duration,
      };
      break;
    }
    case "REVIEWER": {
      const isReject = action === "reject";
      // final_reviewer_id still set after a final reject → resubmission to final
      const isResubmission =
        action === "submit" && Boolean(existing?.final_reviewer_id);
      data = {
        ...data,
        transcript:
          changedState.state === rules.rejectState
            ? transcript
            : task.transcript,
        reviewed_transcript: changedState.state === rules.rejectState
          ? null
          : transcript,
        transcript_marks: isReject
          ? normalizeTranscriptMarks(transcriptMarks, transcript, role)
          : null,
        // Clear when reviewer acts; set true only when re-submitting to final
        is_resubmission: isResubmission,
        ...([rules.submitState, rules.trashState].includes(changedState.state)
          ? { reviewed_at: new Date() }
          : {}),
      };
      break;
    }
    case "FINAL_REVIEWER": {
      const isReject = action === "reject";
      data = {
        ...data,
        reviewed_transcript:
          changedState.state === rules.rejectState
            ? transcript
            : task.reviewed_transcript,
        final_transcript: changedState.state === rules.rejectState
          ? null
          : transcript,
        transcript_marks: isReject
          ? normalizeTranscriptMarks(transcriptMarks, transcript, role)
          : null,
        is_resubmission: false,
        ...([rules.submitState, rules.trashState].includes(changedState.state)
          ? { finalised_reviewed_at: new Date() }
          : {}),
      };
      break;
    }
  }

  const updatedTask = await prisma.task.update({
    where: { id },
    data,
  });

  // console.log('updateTask', { updatedTask, data, id })
  if (updatedTask) {
    // [Reason] Adjust cached sidebar counts immediately without forcing a DB recount
    if (beforeTask) {
      applyTaskTransitionToProgressCache(
        toTaskProgressSnapshot(beforeTask),
        toTaskProgressSnapshot(updatedTask)
      );
    }

    if (action === "submit" && role === "TRANSCRIBER") {
      void notifyTranscriptionQueueMilestone(updatedTask.group_id);
    }

    // The client applies progressDelta to its own counters and prepends
    // historyItem, so it doesn't have to re-query progress and history.
    const progressDelta =
      beforeTask && actor
        ? diffProgress(
            computeTaskProgressContribution(
              toTaskProgressSnapshot(beforeTask),
              role,
              actor.id,
              actor.groupId
            ),
            computeTaskProgressContribution(
              toTaskProgressSnapshot(updatedTask),
              role,
              actor.id,
              actor.groupId
            )
          )
        : null;
    const historyStates = toStateArray(rules.historyStates);
    const historyItem = historyStates.includes(updatedTask.state)
      ? {
          id: updatedTask.id,
          group_id: updatedTask.group_id,
          state: updatedTask.state,
          inference_transcript: updatedTask.inference_transcript,
          transcript: updatedTask.transcript,
          reviewed_transcript: updatedTask.reviewed_transcript,
          final_transcript: updatedTask.final_transcript,
        }
      : null;

    return { msg: taskToastMsg(action), updatedTask, progressDelta, historyItem };
  }
  return { error: "Error updating task" };
};

function toStateArray(states: State | State[]): State[] {
  return Array.isArray(states) ? states : [states];
}

function diffProgress(
  before: UserProgressStats,
  after: UserProgressStats
): UserProgressStats {
  return {
    completedTaskCount: after.completedTaskCount - before.completedTaskCount,
    totalTaskCount: after.totalTaskCount - before.totalTaskCount,
    totalTaskPassed: after.totalTaskPassed - before.totalTaskPassed,
    rejectedTaskCount: after.rejectedTaskCount - before.rejectedTaskCount,
  };
}

// [Reason] Alert managers when any group's transcription queue hits exactly 100 or 0.
// Runs after the response is sent; never throws.
async function notifyTranscriptionQueueMilestone(groupId: number) {
  try {
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      select: { name: true, notification_enabled: true },
    });
    // [Reason] Skip Slack milestones entirely when the group has notifications disabled
    if (!group?.notification_enabled) return;

    const remainingTasks = await prisma.task.count({
      where: { group_id: groupId, state: "transcribing" },
    });
    if (![100, 0].includes(remainingTasks)) return;

    const recipients = await prisma.user.findMany({
      where: {
        role: "FINAL_REVIEWER",
        slack_user_id: { not: null },
      },
      select: { slack_user_id: true },
    });

    const message =
      `📢 Group Queue Update\n\n` +
      `Group: ${group.name}\n\n` +
      `There are now ${remainingTasks} transcription tasks remaining in this group.`;

    for (const recipient of recipients) {
      const slackUserId = recipient.slack_user_id?.trim();
      if (!slackUserId) continue;
      try {
        await sendSlackMessage(slackUserId, message);
      } catch (error) {
        console.error("Failed to send Slack queue notification:", error);
      }
    }
  } catch (error) {
    console.error("Failed to send Slack queue notification:", error);
  }
}

// toast messages
export const taskToastMsg = (action: TaskActionType): { success: string } => {
  switch (action) {
    case "submit":
      return { success: "Task is submitted successfully" };
    case "save":
      return { success: "Task is saved successfully" };
    case "trash":
      return { success: "Task is trashed successfully" };
    case "reject":
      return { success: "Task is rejected successfully" };
    default:
      return { success: "" };
  }
};

// admin override
export const revertTaskState = async (id: number, state: string) => {
  const newState =
    state === "submitted"
      ? "transcribing"
      : state === "accepted"
        ? "submitted"
        : "accepted";

  return prisma.task.update({
    where: { id },
    data: { state: newState },
  });
};
