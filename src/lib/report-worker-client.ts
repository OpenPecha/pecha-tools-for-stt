import path from "node:path";
import { Worker } from "node:worker_threads";

export interface ReportInput {
  users: { id: number; name: string; role: string }[];
  tasks: object[];
  from?: Date;
  to?: Date;
}

export interface ReportResult {
  users: any[];
  reviewers: any[];
  finalReviewers: any[];
}

interface PendingJob {
  resolve: (result: ReportResult) => void;
  reject: (error: Error) => void;
}

interface ReportWorkerState {
  worker: Worker;
  pending: Map<number, PendingJob>;
  nextId: number;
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

  // [Reason] On a crash, fail every waiting report and let the next request start a fresh worker
  const fail = (error: Error) => {
    if (globalForWorker.reportWorkerState === state) {
      globalForWorker.reportWorkerState = undefined;
    }
    state.pending.forEach((job) => job.reject(error));
    state.pending.clear();
  };

  worker.on("message", ({ id, result, error }) => {
    const job = state.pending.get(id);
    if (!job) return;
    state.pending.delete(id);
    // [Reason] An idle worker should not keep the process alive during shutdown
    if (state.pending.size === 0) worker.unref();
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`Report worker exited (code ${code})`)));

  return state;
}

/** Builds the report off the main thread. Rejects if the worker fails. */
export function buildReportInWorker(input: ReportInput): Promise<ReportResult> {
  const state = (globalForWorker.reportWorkerState ??= startWorker());
  const id = state.nextId++;

  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    state.worker.ref();
    try {
      state.worker.postMessage({ id, input });
    } catch (error) {
      state.pending.delete(id);
      if (state.pending.size === 0) state.worker.unref();
      reject(error as Error);
    }
  });
}
