import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ForgeCron from "./ForgeCron.ts";
import * as Store from "./SuperAgentStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { deliverContinuations } from "./continuations.ts";
import { deliverNotices } from "./delivery.ts";
import { isUnfinishedGoal, observe, type WorkerObservation } from "./observations.ts";
import { readRemoteWorkersDetailed } from "./remoteWorkers.ts";

export const SUPER_AGENT_FAST_POLL_MS = 5_000;
const SUPER_AGENT_IDLE_POLL_MS = 10_000;
const SUPER_AGENT_FULL_REMOTE_SCAN_MS = 60_000;
const MIN_WAKE_SLEEP_MS = 250;

export interface SuperAgentObserverDependencies {
  readonly links: Pick<PeerLinks.PeerLinks["Service"], "enabled" | "names">;
  readonly peers: PeerMcpClient.PeerMcpClient["Service"];
  readonly store: Store.SuperAgentStore["Service"];
  readonly cron: Pick<ForgeCron.ForgeCron["Service"], "observe">;
  readonly threads: Pick<
    Threads.ThreadManagementService["Service"],
    "getThreadShell" | "listProjectThreads" | "sendToThread"
  >;
}

export function makeSuperAgentObserver(deps: SuperAgentObserverDependencies) {
  const { links, peers, store, cron, threads } = deps;
  let lastFullRemoteScanAt: number | null = null;
  const unreachableUntil = new Map<string, number>();

  const tick = Effect.fn("SuperAgentObserver.tick")(function* () {
    yield* store.syncMemory;
    const state = yield* store.stored;
    if (!state.threadId || !state.projectId) return;
    yield* deliverNotices(store, threads);
    if (state.observation.paused) return;
    yield* deliverContinuations(store, threads, peers);
    const manager = yield* threads.getThreadShell(state.threadId);
    if (!manager || manager.pendingRuntimeRequest || manager.archivedAt || manager.deletedAt)
      return;
    let pending = state.observation.pending;
    if (!pending) {
      const now = yield* Clock.currentTimeMillis;
      const entries = yield* threads.listProjectThreads({ includeSubagents: false });
      const localIds = new Set<ThreadId>();
      for (const entry of entries) {
        if (entry.id !== state.threadId) localIds.add(entry.id);
      }
      const trackedByEnvironment = new Map<string, Array<ThreadId>>();
      for (const record of state.records) {
        if (!isUnfinishedGoal(record) || !record.workerThreadId) continue;
        if (record.workerEnvironmentId) {
          const list = trackedByEnvironment.get(record.workerEnvironmentId) ?? [];
          if (!list.includes(record.workerThreadId)) list.push(record.workerThreadId);
          trackedByEnvironment.set(record.workerEnvironmentId, list);
        } else if (record.workerThreadId !== state.threadId) {
          localIds.add(record.workerThreadId);
        }
      }
      const workers = yield* Effect.forEach([...localIds], (id) => threads.getThreadShell(id), {
        concurrency: 4,
      });
      const observations: WorkerObservation[] = workers
        .filter((w) => w !== null)
        .map((w) => ({
          id: w.id,
          status: w.status,
          run: w.latestRunId,
          pending: w.pendingRuntimeRequest?.id ?? null,
          items: w.visibleItemCount,
          updatedAt: DateTime.toEpochMillis(w.updatedAt),
        }));
      const isFullRemoteScan =
        state.observation.workerSignals === null ||
        lastFullRemoteScanAt === null ||
        now - lastFullRemoteScanAt >= SUPER_AGENT_FULL_REMOTE_SCAN_MS;
      const skipEnvironmentIds = new Set<string>();
      if (!isFullRemoteScan) {
        for (const [envId, retryAt] of unreachableUntil) {
          if (retryAt > now) skipEnvironmentIds.add(envId);
          else unreachableUntil.delete(envId);
        }
      }
      const remote = yield* readRemoteWorkersDetailed(links, peers, {
        fast: !isFullRemoteScan,
        skipEnvironmentIds,
        trackedByEnvironment,
      });
      if (isFullRemoteScan) lastFullRemoteScanAt = now;
      const unreachableSet = new Set(remote.unreachableEnvironmentIds);
      for (const envId of unreachableUntil.keys()) {
        if (!skipEnvironmentIds.has(envId) && !unreachableSet.has(envId)) {
          unreachableUntil.delete(envId);
        }
      }
      for (const envId of unreachableSet) {
        unreachableUntil.set(envId, now + SUPER_AGENT_FULL_REMOTE_SCAN_MS);
      }
      const cronWorkers = yield* cron.observe;
      const next = observe(
        state.observation,
        [...observations, ...remote.workers, ...cronWorkers],
        state.records,
        now,
        {
          partialPrefixes: remote.partialPrefixes,
          skippedPrefixes: remote.skippedPrefixes,
        },
      );
      if (next === state.observation) return;
      if (!(yield* store.recordObservation(next, state.observation))) return;
      pending = next.pending;
    }
    if (!pending) return;
    // Mode "auto" steers providers holding an active background-wait run (e.g. Antigravity)
    // and falls back to queuing when steering is unavailable.
    yield* threads.sendToThread({
      projectId: state.projectId,
      threadId: state.threadId,
      commandId: CommandId.make(pending.id),
      messageId: MessageId.make(pending.id),
      text: pending.text,
      attachments: [],
      mode: "auto",
      createdBy: "system",
      creationSource: "server",
    });
    // The request identity survives restart; a lost receipt reuses the same native command.
    const latest = yield* store.stored;
    if (latest.observation.pending?.id === pending.id)
      yield* store.recordObservation({ ...latest.observation, pending: null }, latest.observation);
  });

  const nextSleepMs = Effect.gen(function* () {
    const state = yield* store.stored;
    if (!state.threadId || !state.projectId || state.observation.paused) {
      return SUPER_AGENT_FULL_REMOTE_SCAN_MS;
    }
    if (state.observation.pending) return SUPER_AGENT_FAST_POLL_MS;
    const hasActiveWorker = Object.values(state.observation.workerSignals ?? {}).some((signal) =>
      signal.startsWith('["active",'),
    );
    const hasOpenGoal = state.records.some(isUnfinishedGoal);
    const baseMs =
      hasActiveWorker || hasOpenGoal || state.observation.queuedWorkerIds.length > 0
        ? SUPER_AGENT_FAST_POLL_MS
        : SUPER_AGENT_IDLE_POLL_MS;
    if (state.observation.eventReadyAt !== null) {
      const untilReady = state.observation.eventReadyAt - (yield* Clock.currentTimeMillis);
      return Math.max(MIN_WAKE_SLEEP_MS, Math.min(baseMs, untilReady));
    }
    return baseMs;
  });

  return { tick, nextSleepMs };
}

const start = Effect.gen(function* () {
  const observer = makeSuperAgentObserver({
    links: yield* PeerLinks.PeerLinks,
    peers: yield* PeerMcpClient.PeerMcpClient,
    store: yield* Store.SuperAgentStore,
    cron: yield* ForgeCron.ForgeCron,
    threads: yield* Threads.ThreadManagementService,
  });
  yield* observer.tick().pipe(
    Effect.catch(() =>
      Effect.logWarning(
        "Super Agent background inspection failed; durable pending work is retained.",
      ),
    ),
    Effect.andThen(observer.nextSleepMs),
    Effect.flatMap((ms) => Effect.sleep(Duration.millis(ms))),
    Effect.forever,
    Effect.forkScoped,
  );
});
export const layer = Layer.effectDiscard(start);
