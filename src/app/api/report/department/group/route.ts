import { NextResponse } from "next/server";
import prisma from "@/service/db";
// [Reason] Runs report maths in a worker thread so other requests are not blocked
import { buildReportInWorker } from "@/lib/report-worker-client";
import { shareInFlight } from "@/lib/in-flight";
import { loadReportTasks } from "@/lib/report-tasks";
import { getReportDateRange } from "@/lib/reportDateRange";
import { getCache, setCache } from "@/lib/cache";
import { requireFinalReviewerApi } from "@/lib/auth/requireUser";
import { withAccessLog } from "@/lib/logger/with-access-log";

export const runtime = "nodejs";
// [Fix] Force dynamic rendering since this route reads request.url/searchParams and must not be statically optimized
export const dynamic = "force-dynamic";

/* ---------------- helpers ---------------- */

function tibetanSyllableCount(text?: string | null) {
  if (!text) return 0;
  const tibetanOnly = text.replace(/[^\u0F00-\u0FFF]+/g, "");
  return tibetanOnly.split(/[་།]/).filter(Boolean).length;
}

/* ---------------- API ---------------- */

export const GET = withAccessLog(async (req: Request) => {
  // [Reason] Reports are admin-only (FINAL_REVIEWER).
  const auth = await requireFinalReviewerApi();
  if ("response" in auth) return auth.response;
  try {
    const { searchParams } = new URL(req.url);

    const groupId = Number(searchParams.get("groupId"));
    let fromStr = searchParams.get("from");
    let toStr = searchParams.get("to");

    if (!groupId || !fromStr || !toStr) {
      return NextResponse.json({ error: "Invalid params" }, { status: 400 });
    }

    // Cache Check
    const cacheKey = `report:group:${groupId}:${fromStr}:${toStr}`;
    const cached = getCache(cacheKey);
    if (cached) {
      // console.log("Serving cached group report", cacheKey);
      return NextResponse.json(cached);
    }

    const range = getReportDateRange(fromStr, toStr);
    if (!range) {
      return NextResponse.json({ error: "Invalid date range" }, { status: 400 });
    }
    const { gte: from, lte: to } = range;

    // [Reason] Identical requests wait for the running report instead of repeating it
    const result = await shareInFlight(cacheKey, async () => {
      /* ---------------- DB FETCH ---------------- */

      const users = await prisma.user.findMany({
        where: { group_id: groupId },
        select: { id: true, name: true, role: true },
      });

      /* ---------------- REPORT LOGIC ---------------- */
      // [Reason] Stream tasks in batches so a large report cannot use up the server's memory
      const report = await buildReportInWorker({
        users,
        from,
        to,
        batches: loadReportTasks(groupId, from, to),
      });

      const result = {
        users: report.users,
        reviewers: report.reviewers,
        finalReviewers: report.finalReviewers
      };

      // Cache result for 1 minute
      setCache(cacheKey, result, 60000);

      return result;
    });

    return NextResponse.json(result, { status: 200 });
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
});
