import type { Role, State } from "@prisma/client";
import { TASK_RULES } from "@/constants/taskRules";

const RELEASE_ROLES: Role[] = ["TRANSCRIBER", "REVIEWER", "FINAL_REVIEWER"];

export function userAssignmentScopeChanged(
  before: { group_id: number; role: Role },
  after: { group_id: number; role: Role }
): boolean {
  return before.group_id !== after.group_id || before.role !== after.role;
}

export type InProgressReleaseFilter = {
  group_id: number;
  state: State;
  transcriber_id?: number;
  reviewer_id?: number;
  final_reviewer_id?: number;
};

/** OR branches for tasks that should be unassigned when a user leaves a group/role. */
export function inProgressReleaseFilters(
  userId: number,
  groupId: number
): InProgressReleaseFilter[] {
  return RELEASE_ROLES.map((role) => {
    const { workingState, idField } = TASK_RULES[role];
    return {
      group_id: groupId,
      state: workingState,
      [idField]: userId,
    } as InProgressReleaseFilter;
  });
}