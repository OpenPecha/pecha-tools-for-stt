// [Reason] Protects pay reports: worker results, failure handling and request sharing
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shareInFlight } from "./in-flight";
import { buildReportInWorker } from "./report-worker-client";

const day = new Date("2026-12-15T00:00:00Z");
const input = {
  users: [{ id: 1, name: "A", role: "TRANSCRIBER" }],
  batches: [[
    {
      id: 1,
      state: "accepted",
      audio_duration: 120,
      transcriber_id: 1,
      inference_transcript: "ཀ་ཁ་",
      transcript: "ཀ་ག་",
      reviewed_transcript: "ཀ་ག་ང་",
      submitted_at: day,
      reviewed_at: day,
    },
  ]],
  from: new Date("2026-12-01T00:00:00Z"),
  to: new Date("2026-12-31T00:00:00Z"),
};

describe("buildReportInWorker", () => {
  it("returns the pay inputs and error counts", async () => {
    const { users } = await buildReportInWorker(input);
    assert.equal(users[0].reviewedInMin, 2);
    assert.equal(users[0].noReviewed, 1);
    assert.equal(users[0].syllableCount, 3);
    assert.equal(users[0].transcriberCer, 1);
    assert.equal(users[0].totalCer, 2);
  });

  it("rejects when the calculation fails, then keeps working", async () => {
    await assert.rejects(buildReportInWorker({ ...input, batches: [[null as any]] }));
    assert.equal((await buildReportInWorker(input)).users.length, 1);
  });

  it("adds up batches before rounding, so batch size never changes pay", async () => {
    const task = { ...input.batches[0][0], audio_duration: 0.2 };
    const all = Array.from({ length: 9 }, () => task);
    const one = await buildReportInWorker({ ...input, batches: [all] });
    const many = await buildReportInWorker({ ...input, batches: all.map((t) => [t]) });
    assert.deepEqual(many, one);
    assert.equal(many.users[0].reviewedInMin, 0.03);
  });

  it("rejects when loading a batch fails, then keeps working", async () => {
    async function* broken() {
      yield input.batches[0];
      throw new Error("db down");
    }
    await assert.rejects(buildReportInWorker({ ...input, batches: broken() }), /db down/);
    assert.equal((await buildReportInWorker(input)).users[0].noReviewed, 1);
  });

  it("rejects waiting reports on a crash, then starts a new worker", async () => {
    const waiting = buildReportInWorker(input);
    const crashed = assert.rejects(waiting, /exited/);
    (globalThis as any).reportWorkerState.worker.terminate();
    await crashed;
    assert.equal((await buildReportInWorker(input)).users.length, 1);
  });
});

describe("shareInFlight", () => {
  it("runs identical work once and different work separately", async () => {
    let runs = 0;
    const work = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ++runs;
    };
    const [a, b] = await Promise.all([shareInFlight("x", work), shareInFlight("x", work)]);
    assert.equal(a, b);
    assert.equal(runs, 1);
    await Promise.all([shareInFlight("x", work), shareInFlight("y", work)]);
    assert.equal(runs, 3);
  });

  it("allows a retry after a failure", async () => {
    await assert.rejects(shareInFlight("z", async () => { throw new Error("db down"); }));
    assert.equal(await shareInFlight("z", async () => "ok"), "ok");
  });
});
