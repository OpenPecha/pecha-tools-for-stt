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

// [Reason] Keeps only running totals so tasks can arrive in small batches; holding every transcript got the server killed for memory
function createReport({ users, from, to }) {
  const transcribers = new Map();
  const reviewers = new Map();
  const finalReviewers = new Map();

  for (const u of users) {
    if (u.role === "TRANSCRIBER") {
      transcribers.set(u.id, {
        user: u,
        submittedSecs: 0,
        reviewedSecs: 0,
        trashedSecs: 0,
        noSubmitted: 0,
        noReviewedBasedOnSubmitted: 0,
        noReviewed: 0,
        syllableCount: 0,
        transcriberSyllableCount: 0,
        transcriberCer: 0,
        totalCer: 0,
        noTranscriptCorrected: 0,
        characterCount: 0,
      });
    } else if (u.role === "REVIEWER") {
      reviewers.set(u.id, {
        user: u,
        reviewedSecs: 0,
        noReviewed: 0,
        noAccepted: 0,
        noFinalised: 0,
        noReviewedTranscriptCorrected: 0,
        characterCount: 0,
        totalCer: 0,
      });
    } else if (u.role === "FINAL_REVIEWER") {
      finalReviewers.set(u.id, { user: u, noFinalised: 0, finalisedSecs: 0 });
    }
  }

  function addTranscriberTask(s, t) {
    /* submitted window */
    if (
      ["submitted", "accepted", "finalised"].includes(t.state) &&
      inRange(t.submitted_at, from, to)
    ) {
      s.noSubmitted++;
      s.submittedSecs += t.audio_duration || 0;
      s.transcriberSyllableCount += tibetanSyllableCount(t.transcript);

      if (t.inference_transcript && t.transcript) {
        s.transcriberCer += levenshtein.get(t.inference_transcript, t.transcript);
      }
    }

    /* reviewed */
    if (
      ["accepted", "finalised"].includes(t.state) &&
      inRange(t.reviewed_at, from, to)
    ) {
      s.noReviewed++;
      s.reviewedSecs += t.audio_duration || 0;
      s.syllableCount += tibetanSyllableCount(t.reviewed_transcript);
      s.characterCount += t.transcript?.length || 0;

      if (t.transcript && t.reviewed_transcript) {
        s.totalCer += levenshtein.get(t.transcript, t.reviewed_transcript);
      }

      if (t.transcriber_is_correct === false) s.noTranscriptCorrected++;
    }

    /* reviewed based on submitted */
    if (
      ["accepted", "finalised"].includes(t.state) &&
      inRange(t.submitted_at, from, to)
    ) {
      s.noReviewedBasedOnSubmitted++;
    }

    /* trashed */
    if (t.state === "trashed" && inRange(t.submitted_at, from, to)) {
      s.trashedSecs += t.audio_duration || 0;
    }
  }

  function addReviewerTask(s, t) {
    if (
      ["accepted", "finalised"].includes(t.state) &&
      inRange(t.reviewed_at, from, to)
    ) {
      s.noReviewed++;
      s.reviewedSecs += t.audio_duration || 0;

      if (t.state === "accepted") s.noAccepted++;
      if (t.state === "finalised") s.noFinalised++;

      if (t.reviewed_transcript && t.final_transcript) {
        s.characterCount += t.reviewed_transcript.length;
        s.totalCer += levenshtein.get(t.reviewed_transcript, t.final_transcript);

        if (t.reviewer_is_correct === false) s.noReviewedTranscriptCorrected++;
      }
    }
  }

  function addFinalReviewerTask(s, t) {
    if (t.state === "finalised" && inRange(t.finalised_reviewed_at, from, to)) {
      s.noFinalised++;
      s.finalisedSecs += t.audio_duration || 0;
    }
  }

  return {
    add(tasks) {
      for (const t of tasks) {
        const transcriber = transcribers.get(t.transcriber_id);
        if (transcriber) addTranscriberTask(transcriber, t);
        const reviewer = reviewers.get(t.reviewer_id);
        if (reviewer) addReviewerTask(reviewer, t);
        const finalReviewer = finalReviewers.get(t.final_reviewer_id);
        if (finalReviewer) addFinalReviewerTask(finalReviewer, t);
      }
    },

    finish() {
      return {
        users: [...transcribers.values()].map((s) => ({
          id: s.user.id,
          name: s.user.name,
          noSubmitted: s.noSubmitted,
          noReviewedBasedOnSubmitted: s.noReviewedBasedOnSubmitted,
          noReviewed: s.noReviewed,
          submittedInMin: +(s.submittedSecs / 60).toFixed(2),
          reviewedInMin: +(s.reviewedSecs / 60).toFixed(2),
          trashedInMin: +(s.trashedSecs / 60).toFixed(2),
          syllableCount: s.syllableCount,
          transcriberSyllableCount: s.transcriberSyllableCount,
          transcriberCer: s.transcriberCer,
          noTranscriptCorrected: s.noTranscriptCorrected,
          characterCount: s.characterCount,
          totalCer: s.totalCer,
        })),
        reviewers: [...reviewers.values()].map((s) => ({
          id: s.user.id,
          name: s.user.name,
          noReviewed: s.noReviewed,
          noAccepted: s.noAccepted,
          noFinalised: s.noFinalised,
          reviewedInMin: +(s.reviewedSecs / 60).toFixed(2),
          noReviewedTranscriptCorrected: s.noReviewedTranscriptCorrected,
          totalCer: s.totalCer,
          characterCount: s.characterCount,
        })),
        finalReviewers: [...finalReviewers.values()].map((s) => ({
          id: s.user.id,
          name: s.user.name,
          noFinalised: s.noFinalised,
          finalisedInMin: +(s.finalisedSecs / 60).toFixed(2),
        })),
      };
    },
  };
}

// [Reason] Reports in progress by id. Every message is answered, so the sender loads the next batch only when this one is done
if (parentPort) {
  const reports = new Map();
  parentPort.on("message", ({ callId, reportId, type, data }) => {
    try {
      let result;
      if (type === "start") {
        reports.set(reportId, createReport(data));
      } else if (type === "add") {
        reports.get(reportId).add(data);
      } else if (type === "finish") {
        result = reports.get(reportId).finish();
        reports.delete(reportId);
      } else if (type === "cancel") {
        reports.delete(reportId);
      }
      parentPort.postMessage({ callId, result });
    } catch (error) {
      reports.delete(reportId);
      parentPort.postMessage({
        callId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

module.exports = { createReport };
