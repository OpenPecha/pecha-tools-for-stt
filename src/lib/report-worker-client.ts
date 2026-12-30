import path from "node:path";
import { Worker } from "node:worker_threads";

export interface ReportInput {
  users: { id: number; name: string; role: string }[];
  // [Reason] Batches are pulled one at a time so only one is in memory
  batches: Iterable<object[]> | AsyncIterable<object[]>;
  from?: Date;
  to?: Date;
}

export interface ReportResult {
  users: any[];
  reviewers: any[];
  finalReviewers: any[];
}

interface PendingCall {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
}

interface ReportWorkerState {
  worker: Worker;
  pending: Map<number, PendingCall>;
  nextId: number;
  failure?: Error;
}

// [Reason] One worker per process (kept across dev reloads) so reports queue instead of competing for CPU
const globalForWorker = globalThis as unknown as {
  reportWorkerState?: ReportWorkerState;
};

function startWorker(): ReportWorkerState {
  // [Reason] Resolved from the project root because Next.js does not bundle this file
  const worker = new Worker(
    path.join(process.cwd(), "src", "workers", "reportWorker.js")
  );
  const state: ReportWorkerState = { worker, pending: new Map(), nextId: 1 };

  // [Reason] On a crash, fail every unfinished report and let the next request start a fresh worker
  const fail = (error: Error) => {
    state.failure ??= error;
    if (globalForWorker.reportWorkerState === state) {
      globalForWorker.reportWorkerState = undefined;
    }
    state.pending.forEach((call) => call.reject(error));
    state.pending.clear();
  };

  worker.on("message", ({ callId, result, error }) => {
    const call = state.pending.get(callId);
    if (!call) return;
    state.pending.delete(callId);
    // [Reason] An idle worker should not keep the process alive during shutdown
    if (state.pending.size === 0) worker.unref();
    if (error) call.reject(new Error(error));
    else call.resolve(result);
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`Report worker exited (code ${code})`)));

  return state;
}

function callWorker(
  state: ReportWorkerState,
  reportId: number,
  type: "start" | "add" | "finish" | "cancel",
  data?: unknown
): Promise<any> {
  // [Reason] A report's totals die with its worker, so it must fail rather than continue on a new one
  if (state.failure) return Promise.reject(state.failure);
  const callId = state.nextId++;

  return new Promise((resolve, reject) => {
    state.pending.set(callId, { resolve, reject });
    state.worker.ref();
    try {
      state.worker.postMessage({ callId, reportId, type, data });
    } catch (error) {
      state.pending.delete(callId);
      if (state.pending.size === 0) state.worker.unref();
      reject(error as Error);
    }
  });
}

/** Builds the report off the main thread, one batch at a time. Rejects if any part fails. */
export async function buildReportInWorker({
  users,
  batches,
  from,
  to,
}: ReportInput): Promise<ReportResult> {
  const state = (globalForWorker.reportWorkerState ??= startWorker());
  const reportId = state.nextId++;

  try {
    await callWorker(state, reportId, "start", { users, from, to });
    for await (const tasks of batches) {
      await callWorker(state, reportId, "add", tasks);
    }
    return await callWorker(state, reportId, "finish");
  } catch (error) {
    // [Reason] Free the unfinished totals in the worker; the original error is what matters
    callWorker(state, reportId, "cancel").catch(() => {});
    throw error;
  }
}
