// [Reason] Report maths runs in a worker thread so transcript comparisons never block the web server.
// Plain CommonJS because Node loads this file directly, outside the Next.js bundle.
const { parentPort } = require("node:worker_threads");
const levenshtein = require("fast-levenshtein");

/* ---------- helpers ---------- */

function tibetanSyllableCount(text) {
  if (!text) return 0;
  const tibetanOnly = text.replace(/[^\u0F00-\u0FFF]+/g, "");
  return tibetanOnly.split(/[་།]/).filter(Boolean).length;
}

function inRange(dt, from, to) {
  if (!dt) return false;
  // Convert to date if it's a string fromprisma
  const d = dt instanceof Date ? dt : new Date(dt);
  const t = d.getTime();
  if (from && t < from.getTime()) return false;
  if (to && t > to.getTime()) return false;
  return true;
}

/* ---------- main engine ---------- */

function buildReport({
  users,
  tasks,
  from,
  to,
}) {
  /* ---------- CACHES (Request Level) ---------- */
  const syllableCache = new Map();
  const getSyllables = (txt) => {
    if (!txt) return 0;
    const cached = syllableCache.get(txt);
    if (cached !== undefined) return cached;

    const val = tibetanSyllableCount(txt);
    syllableCache.set(txt, val);
    return val;
  };

  const cerCache = new Map();
  const getCer = (a, b) => {
    if (!a || !b) return 0;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const cached = cerCache.get(key);
    if (cached !== undefined) return cached;

    const val = levenshtein.get(a, b);
    cerCache.set(key, val);
    return val;
  };

  /* ---------- TASK MAPS ---------- */
  const transcriberMap = new Map();
  const reviewerMap = new Map();
  const finalReviewerMap = new Map();

  for (const t of tasks) {
    if (t.transcriber_id !== null && t.transcriber_id !== undefined) {
      let bucket = transcriberMap.get(t.transcriber_id);
      if (!bucket) {
        bucket = [];
        transcriberMap.set(t.transcriber_id, bucket);
      }
      bucket.push(t);
    }

    if (t.reviewer_id !== null && t.reviewer_id !== undefined) {
      let bucket = reviewerMap.get(t.reviewer_id);
      if (!bucket) {
        bucket = [];
        reviewerMap.set(t.reviewer_id, bucket);
      }
      bucket.push(t);
    }

    if (t.final_reviewer_id !== null && t.final_reviewer_id !== undefined) {
      let bucket = finalReviewerMap.get(t.final_reviewer_id);
      if (!bucket) {
        bucket = [];
        finalReviewerMap.set(t.final_reviewer_id, bucket);
      }
      bucket.push(t);
    }
  }

  /* ---------- OUTPUT ---------- */
  const usersOut = [];
  const reviewersOut = [];
  const finalReviewersOut = [];

  /* ---------- USERS ---------- */
  for (const u of users) {
    /* ===== TRANSCRIBER ===== */
    if (u.role === "TRANSCRIBER") {
      const userTasks = transcriberMap.get(u.id) ?? [];

      let submittedSecs = 0;
      let reviewedSecs = 0;
      let trashedSecs = 0;
      let noSubmitted = 0;
      let noReviewedBasedOnSubmitted = 0;
      let noReviewed = 0;
      let syllableCount = 0;
      let transcriberSyllableCount = 0;
      let transcriberCer = 0;
      let totalCer = 0;
      let noTranscriptCorrected = 0;
      let characterCount = 0;

      for (const t of userTasks) {
        /* submitted window */
        if (
          ["submitted", "accepted", "finalised"].includes(t.state) &&
          inRange(t.submitted_at, from, to)
        ) {
          noSubmitted++;
          submittedSecs += t.audio_duration || 0;
          transcriberSyllableCount += getSyllables(t.transcript);

          if (t.inference_transcript && t.transcript) {
            transcriberCer += getCer(t.inference_transcript, t.transcript);
          }
        }

        /* reviewed */
        if (
          ["accepted", "finalised"].includes(t.state) &&
          inRange(t.reviewed_at, from, to)
        ) {
          noReviewed++;
          reviewedSecs += t.audio_duration || 0;
          syllableCount += getSyllables(t.reviewed_transcript);
          characterCount += t.transcript?.length || 0;

          if (t.transcript && t.reviewed_transcript) {
            totalCer += getCer(t.transcript, t.reviewed_transcript);
          }

          if (t.transcriber_is_correct === false)
            noTranscriptCorrected++;
        }

        /* reviewed based on submitted */
        if (
          ["accepted", "finalised"].includes(t.state) &&
          inRange(t.submitted_at, from, to)
        ) {
          noReviewedBasedOnSubmitted++;
        }

        /* trashed */
        if (
          t.state === "trashed" &&
          inRange(t.submitted_at, from, to)
        ) {
          trashedSecs += t.audio_duration || 0;
        }
      }

      usersOut.push({
        id: u.id,
        name: u.name,
        noSubmitted,
        noReviewedBasedOnSubmitted,
        noReviewed,
        submittedInMin: +(submittedSecs / 60).toFixed(2),
        reviewedInMin: +(reviewedSecs / 60).toFixed(2),
        trashedInMin: +(trashedSecs / 60).toFixed(2),
        syllableCount,
        transcriberSyllableCount,
        transcriberCer,
        noTranscriptCorrected,
        characterCount,
        totalCer,
      });
    }

    /* ===== REVIEWER ===== */
    if (u.role === "REVIEWER") {
      const userTasks = reviewerMap.get(u.id) ?? [];

      let reviewedSecs = 0;
      let noReviewed = 0;
      let noAccepted = 0;
      let noFinalised = 0;
      let noReviewedTranscriptCorrected = 0;
      let characterCount = 0;
      let totalCer = 0;

      for (const t of userTasks) {
        if (
          ["accepted", "finalised"].includes(t.state) &&
          inRange(t.reviewed_at, from, to)
        ) {
          noReviewed++;
          reviewedSecs += t.audio_duration || 0;

          if (t.state === "accepted") noAccepted++;
          if (t.state === "finalised") noFinalised++;

          if (t.reviewed_transcript && t.final_transcript) {
            characterCount += t.reviewed_transcript?.length || 0;
            totalCer += getCer(t.reviewed_transcript, t.final_transcript);

            if (t.reviewer_is_correct === false)
              noReviewedTranscriptCorrected++;
          }
        }
      }

      reviewersOut.push({
        id: u.id,
        name: u.name,
        noReviewed,
        noAccepted,
        noFinalised,
        reviewedInMin: +(reviewedSecs / 60).toFixed(2),
        noReviewedTranscriptCorrected,
        totalCer,
        characterCount,
      });
    }

    /* ===== FINAL REVIEWER ===== */
    if (u.role === "FINAL_REVIEWER") {
      const userTasks = finalReviewerMap.get(u.id) ?? [];

      let noFinalised = 0;
      let finalisedSecs = 0;

      for (const t of userTasks) {
        if (
          t.state === "finalised" &&
          inRange(t.finalised_reviewed_at, from, to)
        ) {
          noFinalised++;
          finalisedSecs += t.audio_duration || 0;
        }
      }

      finalReviewersOut.push({
        id: u.id,
        name: u.name,
        noFinalised,
        finalisedInMin: +(finalisedSecs / 60).toFixed(2),
      });
    }
  }

  return {
    users: usersOut,
    reviewers: reviewersOut,
    finalReviewers: finalReviewersOut,
  };
}

// [Reason] Answer each request by id; report failures explicitly so pay is never shown from a partial result
if (parentPort) {
  parentPort.on("message", ({ id, input }) => {
    try {
      parentPort.postMessage({ id, result: buildReport(input) });
    } catch (error) {
      parentPort.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

module.exports = { buildReport };
