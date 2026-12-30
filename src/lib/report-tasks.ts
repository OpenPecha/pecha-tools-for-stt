import prisma from "@/service/db";

// [Reason] Small enough that even maximum-length transcripts stay around tens of MB per batch
const BATCH_SIZE = 500;

/**
 * Yields a report's tasks in batches.
 * [Reason] Loading every transcript at once got the server killed for memory. Ids are
 * fetched first (small), so each batch is a primary-key lookup, not a repeat date search.
 */
export async function* loadReportTasks(
  groupId: number | { in: number[] },
  from: Date,
  to: Date
) {
  const ids = await prisma.task.findMany({
    where: {
      group_id: groupId,
      OR: [
        { submitted_at: { gte: from, lte: to } },
        { reviewed_at: { gte: from, lte: to } },
        { finalised_reviewed_at: { gte: from, lte: to } },
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    yield await prisma.task.findMany({
      where: { id: { in: ids.slice(i, i + BATCH_SIZE).map((t) => t.id) } },
      orderBy: { id: "asc" },
      select: {
        state: true,
        audio_duration: true,
        transcriber_id: true,
        reviewer_id: true,
        final_reviewer_id: true,
        transcript: true,
        reviewed_transcript: true,
        inference_transcript: true,
        final_transcript: true,
        transcriber_is_correct: true,
        reviewer_is_correct: true,
        submitted_at: true,
        reviewed_at: true,
        finalised_reviewed_at: true,
      },
    });
  }
}
