import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  emptyObservation,
  observe,
  WORKER_COMPLETION_COALESCE_MS,
  type WorkerObservation,
} from "./observations.ts";
import type { SuperAgentRecord } from "@t3tools/contracts";
import { RunId, ThreadId } from "@t3tools/contracts";
const worker: WorkerObservation = {
  id: "worker",
  status: "running",
  run: "run-one",
  pending: null,
  items: 1,
  updatedAt: 0,
};
it("stays silent through twenty hourly unchanged checks and dispatches a changed result once", () => {
  let state = observe(emptyObservation(), [worker], [], 0);
  for (let i = 1; i <= 20; i++) {
    state = observe(state, [{ ...worker, updatedAt: i * 3600000 }], [], i * 3600000);
    expect(state.pending).toBeNull();
  }
  state = observe(state, [{ ...worker, status: "completed" }], [], 21 * 3600000);
  expect(state.pending).toBeNull();
  state = observe(state, [{ ...worker, status: "completed" }], [], 21 * 3600000 + 60000);
  expect(state.pending?.id).toContain("super-agent-observe:");
  const pending = state;
  expect(observe(state, [{ ...worker, status: "completed" }], [], 22 * 3600000)).toBe(pending);
  state = { ...state, pending: null };
  expect(observe(state, [{ ...worker, status: "completed" }], [], 23 * 3600000)).toBe(state);
});
it("checks stalled goals again on schedule without repeating the same progress inquiry and respects explicit pause", () => {
  const goal: SuperAgentRecord = {
    id: "goal",
    kind: "goal",
    title: "Finish the tests",
    content: "Existing authorized task",
    status: "active",
    goalId: null,
    dedupeKey: "tests",
    workerThreadId: ThreadId.make("worker"),
    options: [],
    answer: null,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  let state = observe({ ...emptyObservation(), nextCheckAt: 1 }, [worker], [goal], 0);
  state = observe(state, [worker], [goal], 30 * 60000);
  expect(state.pending?.text).toContain("no progress");
  state = { ...state, pending: null };
  expect(observe(state, [worker], [goal], 60 * 60000).pending?.text).not.toContain("no progress");
  const paused = { ...state, paused: true, nextCheckAt: null, lastStall: null };
  expect(observe(paused, [worker], [goal], 120 * 60000).pending).toBeNull();
  expect(
    observe(paused, [{ ...worker, pending: "question-one" }], [goal], 121 * 60000).pending,
  ).toBeNull();
});

it("gives a later repeat transition a new command identity while retaining a pending delivery identity", () => {
  const idle = [
    {
      id: "remote/connection",
      status: "reachable",
      run: null,
      pending: null,
      items: 0,
      updatedAt: 0,
    },
  ];
  const offline = [{ ...idle[0]!, status: "unreachable" }];
  const initial = observe(emptyObservation(), idle, [], 0);
  const changed = observe(initial, offline, [], 1);
  const first = observe(changed, offline, [], 60001);
  expect(observe(first, offline, [], 60002)).toBe(first);
  const recovering = observe({ ...first, pending: null }, idle, [], 360001);
  const recovered = observe(recovering, idle, [], 420001);
  const changing = observe({ ...recovered, pending: null }, offline, [], 720001);
  const second = observe(changing, offline, [], 780001);
  expect(first.pending).not.toBeNull();
  expect(second.pending).not.toBeNull();
  expect(second.pending?.id).not.toBe(first.pending?.id);
});

it("tracks a Forge-linked goal without pretending its session is a T3 thread", () => {
  const goal: SuperAgentRecord = {
    id: "goal",
    kind: "goal",
    title: "Daily check",
    content: "Check cron results",
    status: "active",
    goalId: null,
    dedupeKey: "cron-check",
    workerThreadId: null,
    forgeSessionId: "cron-one",
    options: [],
    answer: null,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const cron = { ...worker, id: "forge:cron-one" };
  let state = observe({ ...emptyObservation(), nextCheckAt: 1 }, [cron], [goal], 0);
  state = observe(state, [cron], [goal], 30 * 60_000);
  expect(state.pending?.text).toContain("no progress");
  state = { ...state, pending: null };
  for (let i = 1; i <= 24; i++) {
    const next = observe(state, [cron], [goal], i * 3600_000);
    expect(next.pending?.text ?? "").not.toContain("no progress");
    state = { ...next, pending: null };
  }
});

const externalGoal = (
  id: string,
  status: SuperAgentRecord["status"] = "blocked",
): SuperAgentRecord => ({
  id,
  kind: "goal",
  title: `Verify external rollout ${id}`,
  content: "An external owner applies the change. Inspect its rollout evidence.",
  status,
  goalId: null,
  dedupeKey: id,
  workerThreadId: null,
  options: [],
  answer: null,
  updatedAt: "2026-01-01T00:00:00Z",
});
it("dispatches consecutive top-level completions within seconds without 5-minute freeze while keeping cooldown for noise", () => {
  const minute = 60000;
  const a = { ...worker, id: "remote/worker-a" };
  const b = { ...worker, id: "remote/worker-b" };
  const goals = [
    {
      ...externalGoal("goal-a", "active"),
      workerThreadId: ThreadId.make("worker-a"),
      workerEnvironmentId: "remote" as SuperAgentRecord["workerEnvironmentId"],
    },
    {
      ...externalGoal("goal-b", "active"),
      workerThreadId: ThreadId.make("worker-b"),
      workerEnvironmentId: "remote" as SuperAgentRecord["workerEnvironmentId"],
    },
    externalGoal("external"),
  ];
  let state = observe({ ...emptyObservation(), nextCheckAt: 60 * minute }, [a, b], goals, 0);
  const finishedA = { ...a, status: "completed", updatedAt: 10_000 };
  state = observe(state, [finishedA, b], goals, 10_000);
  expect(state.pending).toBeNull();
  state = observe(state, [finishedA, b], goals, 10_000 + WORKER_COMPLETION_COALESCE_MS);
  expect(state.pending).not.toBeNull();
  expect(state.inFlight?.goalIds).toEqual(["goal-a"]);
  expect(state.pending?.text).not.toContain('"id":"external"');
  // Dedup: repeating the same completed worker never re-dispatches.
  const ackedA = { ...state, pending: null };
  expect(observe(ackedA, [finishedA, b], goals, 15_000)).toBe(ackedA);
  // Worker B completes while goal-a is STILL inFlight (unverified) and within 5 minutes of goal-a's dispatch.
  const finishedB = { ...b, status: "completed", updatedAt: 20_000 };
  state = observe(ackedA, [finishedA, finishedB], goals, 20_000);
  expect(state.pending).toBeNull();
  state = JSON.parse(JSON.stringify(state));
  const nextB = observe(
    state,
    [finishedA, finishedB],
    goals,
    20_000 + WORKER_COMPLETION_COALESCE_MS,
  );
  expect(nextB.pending?.text).toContain("remote/worker-b");
  expect(nextB.pending?.text).toContain('"id":"goal-b"');
  expect(nextB.pending?.text).not.toContain('"id":"external"');
  // Unverified coverage for goal-a is preserved across worker-b's interrupt.
  expect(nextB.inFlight).toEqual(ackedA.inFlight);
  // Already-verified worker completions are dropped without dispatching.
  const alreadyChecked = observe(
    { ...state, pending: null },
    [finishedA, finishedB],
    [
      goals[0]!,
      {
        ...goals[1]!,
        verification: {
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(25_000)),
          outcome: "unchanged",
          summary: "Checked",
          evidenceQuote: "Real completed worker evidence",
          evidenceItemId: "result",
          runId: RunId.make("review"),
          fingerprint: "result",
          nextCheckAt: "2026-01-01T01:00:00Z",
        },
      },
      goals[2]!,
    ],
    20_000 + WORKER_COMPLETION_COALESCE_MS,
  );
  expect(alreadyChecked.pending).toBeNull();
});
it("retains the 5-minute cooldown across restart for non-completion connection noise", () => {
  const minute = 60000;
  const conn = {
    id: "remote/connection",
    status: "reachable",
    run: null,
    pending: null,
    items: 0,
    updatedAt: 0,
  };
  let state = observe(emptyObservation(), [conn], [], 0);
  state = observe(state, [{ ...conn, status: "unreachable" }], [], minute);
  expect(state.pending).toBeNull();
  state = observe(state, [{ ...conn, status: "unreachable" }], [], 2 * minute);
  expect(state.pending).not.toBeNull();
  state = observe({ ...state, pending: null }, [conn], [], 3 * minute);
  expect(state.pending).toBeNull();
  state = JSON.parse(JSON.stringify(state));
  expect(observe(state, [conn], [], 6 * minute).pending).toBeNull();
  expect(observe(state, [conn], [], 7 * minute).pending).not.toBeNull();
});
it("preserves unscanned workers during partial fast scans without masking link recovery", () => {
  const recent = { ...worker, id: "remote/recent" };
  const older = { ...worker, id: "remote/older", status: "completed" };
  let state = observe(emptyObservation(), [recent, older], [], 0);
  const completedRecent = { ...recent, status: "completed", updatedAt: 5_000 };
  state = observe(state, [completedRecent], [], 5_000, { partialPrefixes: ["remote/"] });
  expect(state.workerSignals?.["remote/older"]).toBeDefined();
  expect(state.queuedWorkerIds).toEqual(["remote/recent"]);
  state = observe(state, [completedRecent], [], 5_000 + WORKER_COMPLETION_COALESCE_MS, {
    partialPrefixes: ["remote/"],
  });
  expect(state.pending?.text).toContain("remote/recent");
  expect(state.pending?.text).not.toContain("remote/older");
  // Skipped unreachable peer stays preserved without false recovery.
  const offline = [{ ...worker, id: "remote/connection", status: "unreachable" }];
  let down = observe({ ...state, pending: null }, offline, [], 10_000);
  down = observe(down, [], [], 15_000, { skippedPrefixes: ["remote/"] });
  expect(down.workerSignals?.["remote/connection"]).toContain("unreachable");
});
it("ignores ordinary run starts but immediately inspects a new question without dropping unverified coverage", () => {
  const goals = [{ ...externalGoal("linked", "active"), workerThreadId: ThreadId.make(worker.id) }];
  let state = observe({ ...emptyObservation(), nextCheckAt: 600000 }, [worker], goals, 0);
  state = observe(state, [{ ...worker, run: "run-two" }], goals, 60000);
  expect(state.pending).toBeNull();
  const due = observe({ ...state, nextCheckAt: 60001 }, [worker], goals, 60001);
  const question = observe(
    { ...due, pending: null },
    [{ ...worker, pending: "question" }],
    goals,
    60002,
  );
  expect(question.pending?.text).toContain("question");
  expect(question.inFlight).toEqual(due.inFlight);
});
it("does not rediscover the entire remote inventory after a transient connection outage", () => {
  const workers = Array.from({ length: 30 }, (_, i) => ({ ...worker, id: `remote/worker-${i}` }));
  let state = observe(emptyObservation(), workers, [], 0);
  const offline = [{ ...worker, id: "remote/connection", status: "unreachable" }];
  state = observe(state, offline, [], 60000);
  state = observe(state, offline, [], 120000);
  expect(state.pending?.text).toContain("remote/connection");
  state = observe({ ...state, pending: null }, workers, [], 180000);
  expect(state.queuedWorkerIds).toEqual(["remote/connection"]);
});
it("wakes at the chosen deadline for external blocked and pending goals without any worker transition", () => {
  const goals = [externalGoal("external"), externalGoal("pending", "pending")];
  const initial = observe({ ...emptyObservation(), nextCheckAt: 60000 }, [], goals, 0);
  const next = observe(initial, [], goals, 60000);
  expect(next.pending?.text).toContain('"id":"external"');
  expect(next.pending?.text).toContain('"id":"pending"');
  expect(next.nextCheckAt).toBeGreaterThan(60000);
  expect(observe({ ...next, pending: null }, [], goals, 60001).pending).toBeNull();
});
it("offers every unfinished goal in bounded batches, including missing workers, and resumes after a restart", () => {
  const goals = Array.from({ length: 25 }, (_, i) =>
    externalGoal(`goal-${String(i).padStart(2, "0")}`),
  );
  goals.push(externalGoal("completed", "done"), externalGoal("archived", "archived"));
  let state = observe({ ...emptyObservation(), nextCheckAt: 1 }, [], goals, 0);
  const seen = new Set<string>();
  for (let i = 0; i < 3; i++) {
    state = observe(state, [], goals, 1 + i);
    const text = state.pending!.text;
    const batch = JSON.parse(
      text.split("Goal batch JSON:\n")[1]!.split("\nEnd goal batch.")[0]!,
    ) as { id: string }[];
    expect(batch.length).toBeLessThanOrEqual(10);
    batch.forEach((g) => {
      seen.add(g.id);
      const goal = goals.find((x) => x.id === g.id)!;
      const verified = {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(1 + i)),
        outcome: "unchanged",
        summary: "Checked",
        evidenceQuote: "Actual completed read-only evidence",
        evidenceItemId: "read-1",
        runId: RunId.make("inspection"),
        fingerprint: "sample",
        nextCheckAt: DateTime.formatIso(DateTime.makeUnsafe(1800000)),
      } as const;
      goals[goals.indexOf(goal)] = { ...goal, verification: verified };
    });
    state = JSON.parse(JSON.stringify({ ...state, pending: null }));
  }
  expect([...seen].sort()).toEqual(goals.slice(0, 25).map((g) => g.id));
  expect(observe(state, [], goals, 4).pending).toBeNull();
});
it("does not silently abandon unfinished goals when no deadline was saved, but honors an explicit user pause", () => {
  const goals = [externalGoal("external")];
  expect(observe(emptyObservation(), [], goals, 0).pending).not.toBeNull();
  const paused = { ...emptyObservation(), paused: true };
  expect(observe(paused, [worker], goals, 60000).pending).toBeNull();
});

it("keeps a dispatched goal unverified, retries with backoff and does not advance the batch on delivery alone", () => {
  const goals = Array.from({ length: 11 }, (_, i) => externalGoal(`pending-${i}`));
  const sent = observe({ ...emptyObservation(), nextCheckAt: 0 }, [], goals, 1);
  expect(sent.inFlight?.goalIds).toHaveLength(10);
  expect(sent.reviewQueue).toHaveLength(1);
  const accepted = { ...sent, pending: null };
  expect(observe(accepted, [], goals, 60000)).toBe(accepted);
  const retry = observe(accepted, [], goals, 300001);
  expect(retry.inFlight?.attempt).toBe(2);
  expect(retry.inFlight?.goalIds).toEqual(sent.inFlight?.goalIds);
  expect(retry.reviewQueue).toEqual(sent.reviewQueue);
  expect(goals.every((g) => g.verification === undefined)).toBe(true);
});
