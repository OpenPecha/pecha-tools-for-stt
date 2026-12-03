import assert from "node:assert/strict";
import test from "node:test";
import type { Role, State } from "@prisma/client";
import {
  inProgressReleaseFilters,
  userAssignmentScopeChanged,
} from "./release-in-progress-assignments";

test("userAssignmentScopeChanged is false when only identity fields would change", () => {
  const base = { group_id: 5, role: "TRANSCRIBER" as Role };
  assert.equal(
    userAssignmentScopeChanged(base, { group_id: 5, role: "TRANSCRIBER" }),
    false
  );
});

test("userAssignmentScopeChanged is true on role change", () => {
  assert.equal(
    userAssignmentScopeChanged(
      { group_id: 5, role: "TRANSCRIBER" },
      { group_id: 5, role: "REVIEWER" }
    ),
    true
  );
});

test("userAssignmentScopeChanged is true on group change", () => {
  assert.equal(
    userAssignmentScopeChanged(
      { group_id: 5, role: "TRANSCRIBER" },
      { group_id: 8, role: "TRANSCRIBER" }
    ),
    true
  );
});

test("inProgressReleaseFilters only targets working states per role", () => {
  const userId = 42;
  const groupId = 14;
  const filters = inProgressReleaseFilters(userId, groupId);

  assert.equal(filters.length, 3);

  const byState = new Map<State, string>();
  for (const f of filters) {
    if (f.transcriber_id === userId) byState.set(f.state, "transcriber_id");
    if (f.reviewer_id === userId) byState.set(f.state, "reviewer_id");
    if (f.final_reviewer_id === userId) byState.set(f.state, "final_reviewer_id");
    assert.equal(f.group_id, groupId);
  }

  assert.equal(byState.get("transcribing"), "transcriber_id");
  assert.equal(byState.get("submitted"), "reviewer_id");
  assert.equal(byState.get("accepted"), "final_reviewer_id");
  assert.equal(byState.has("finalised"), false);
});