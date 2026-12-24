import {
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadListItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { PeerLinks } from "../peer/PeerLinks.ts";
import type { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import type { WorkerObservation } from "./observations.ts";

const FAST_PAGE_LIMIT = 25;
const FULL_PAGE_LIMIT = 100;
const LEGACY_PENDING_PROBE_LIMIT = 5;
const TRACKED_READ_LIMIT = 10;
const ACTIVE_STATUSES = new Set(["preparing", "starting", "running", "queued"]);

export interface ReadRemoteWorkersOptions {
  /** Read only the first page of recently updated top-level threads per peer. */
  readonly fast?: boolean;
  /** Peer environment IDs skipped on this tick (e.g. unreachable backoff). */
  readonly skipEnvironmentIds?: ReadonlySet<string>;
  /** Open-goal remote worker threads to observe directly if omitted from the top-level list. */
  readonly trackedByEnvironment?: ReadonlyMap<string, ReadonlyArray<ThreadId>>;
}

export interface RemoteWorkersScanResult {
  readonly workers: ReadonlyArray<WorkerObservation>;
  readonly partialPrefixes: ReadonlyArray<string>;
  readonly skippedPrefixes: ReadonlyArray<string>;
  readonly unreachableEnvironmentIds: ReadonlyArray<string>;
}

const isSubagentThread = (
  thread: Pick<OrchestratorMcpThreadListItem, "threadId" | "relationshipToParent">,
) => thread.relationshipToParent === "subagent" || thread.threadId.startsWith("thread:subagent:");

const pendingTokenFromListItem = (thread: OrchestratorMcpThreadListItem): string | null => {
  if (thread.pendingRequestId) return thread.pendingRequestId;
  if ((thread.pendingRequestCount ?? 0) > 0)
    return `pending:${thread.pendingRequestCount}:${thread.itemCount}`;
  if (thread.status === "waiting") return `waiting:${thread.itemCount}`;
  return null;
};

const pendingTokenFromDetail = (
  detail: OrchestratorMcpThreadReadResult["thread"],
): string | null => {
  if (detail.pendingRequestCount > 0)
    return `pending:${detail.pendingRequestCount}:${detail.itemCount}`;
  if (detail.status === "waiting") return `waiting:${detail.itemCount}`;
  return null;
};

/** Poll only already-authorized T3 links; never create a connection or change credentials. */
export const readRemoteWorkersDetailed = Effect.fn("SuperAgent.readRemoteWorkersDetailed")(
  function* (
    links: Pick<PeerLinks["Service"], "enabled" | "names">,
    peers: PeerMcpClient["Service"],
    options?: ReadRemoteWorkersOptions,
  ) {
    if (!(yield* links.enabled)) {
      return {
        workers: [],
        partialPrefixes: [],
        skippedPrefixes: [],
        unreachableEnvironmentIds: [],
      } satisfies RemoteWorkersScanResult;
    }
    const fast = options?.fast === true;
    const pageLimit = fast ? FAST_PAGE_LIMIT : FULL_PAGE_LIMIT;
    const names = yield* links.names;
    const perLink = yield* Effect.forEach(
      names,
      (link) => {
        const prefix = `${link.environmentId}/`;
        if (options?.skipEnvironmentIds?.has(link.environmentId)) {
          return Effect.succeed({
            workers: [] as ReadonlyArray<WorkerObservation>,
            partialPrefix: null as string | null,
            skippedPrefix: prefix as string | null,
            unreachableEnvironmentId: null as string | null,
          });
        }
        return Effect.gen(function* () {
          const workers: Array<WorkerObservation> = [];
          const seenThreadIds = new Set<string>();
          const legacyActiveIndices: Array<{
            readonly index: number;
            readonly threadId: ThreadId;
          }> = [];
          let partial = false;
          let cursor: number | null = 0;
          while (cursor !== null) {
            const page: OrchestratorMcpThreadListResult = yield* peers.call({
              environmentId: link.environmentId,
              tool: "t3_thread_list",
              arguments: { allProjects: true, includeSubagents: false, cursor, limit: pageLimit },
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
              success: OrchestratorMcpThreadListResult,
            });
            for (const thread of page.threads) {
              if (isSubagentThread(thread)) continue;
              seenThreadIds.add(thread.threadId);
              const pending = pendingTokenFromListItem(thread);
              const index = workers.length;
              workers.push({
                id: `${link.environmentId}/${thread.threadId}`,
                status: thread.status,
                run: thread.latestRunId,
                pending,
                items: thread.itemCount,
                updatedAt: Date.parse(thread.updatedAt),
              });
              // Older peers omit pendingRequestCount from t3_thread_list; probe active threads via t3_thread_read.
              if (
                pending === null &&
                thread.pendingRequestCount === undefined &&
                thread.pendingRequestId === undefined &&
                ACTIVE_STATUSES.has(thread.status) &&
                legacyActiveIndices.length < LEGACY_PENDING_PROBE_LIMIT
              ) {
                legacyActiveIndices.push({ index, threadId: thread.threadId });
              }
            }
            if (fast) {
              if (page.nextCursor !== null) partial = true;
              break;
            }
            if (page.nextCursor !== null && page.nextCursor <= cursor) break;
            cursor = page.nextCursor;
          }
          if (legacyActiveIndices.length > 0) {
            yield* Effect.forEach(
              legacyActiveIndices,
              ({ index, threadId }) =>
                peers
                  .call({
                    environmentId: link.environmentId,
                    tool: "t3_thread_read",
                    arguments: { threadId, limit: 1, runLimit: 1 },
                    limits: { runtimeMode: "approval-required", interactionMode: "default" },
                    success: OrchestratorMcpThreadReadResult,
                  })
                  .pipe(
                    Effect.tap((detail) =>
                      Effect.sync(() => {
                        const pending = pendingTokenFromDetail(detail.thread);
                        if (pending !== null) {
                          const existing = workers[index];
                          if (existing) workers[index] = { ...existing, pending };
                        }
                      }),
                    ),
                    Effect.ignore,
                  ),
              { concurrency: 2 },
            );
          }
          const missingTracked = (options?.trackedByEnvironment?.get(link.environmentId) ?? [])
            .filter((threadId) => !seenThreadIds.has(threadId))
            .slice(0, TRACKED_READ_LIMIT);
          if (missingTracked.length > 0) {
            const extra = yield* Effect.forEach(
              missingTracked,
              (threadId) =>
                peers
                  .call({
                    environmentId: link.environmentId,
                    tool: "t3_thread_read",
                    arguments: { threadId, limit: 1, runLimit: 1 },
                    limits: { runtimeMode: "approval-required", interactionMode: "default" },
                    success: OrchestratorMcpThreadReadResult,
                  })
                  .pipe(
                    Effect.map((detail): WorkerObservation => ({
                      id: `${link.environmentId}/${detail.thread.threadId}`,
                      status: detail.thread.status,
                      run: detail.thread.latestRunId,
                      pending: pendingTokenFromDetail(detail.thread),
                      items: detail.thread.itemCount,
                      updatedAt: Date.parse(detail.thread.updatedAt),
                    })),
                    Effect.orElseSucceed(() => null),
                  ),
              { concurrency: 2 },
            );
            for (const item of extra) {
              if (item !== null) workers.push(item);
            }
          }
          return {
            workers,
            partialPrefix: partial ? prefix : null,
            skippedPrefix: null as string | null,
            unreachableEnvironmentId: null as string | null,
          };
        }).pipe(
          Effect.timeout(fast ? "5 seconds" : "15 seconds"),
          Effect.orElseSucceed(() => ({
            workers: [
              {
                id: `${link.environmentId}/connection`,
                status: "unreachable",
                run: null,
                pending: null,
                items: 0,
                updatedAt: 0,
              },
            ],
            partialPrefix: null as string | null,
            skippedPrefix: null as string | null,
            unreachableEnvironmentId: link.environmentId,
          })),
        );
      },
      { concurrency: 2 },
    );
    return {
      workers: perLink.flatMap((entry) => entry.workers),
      partialPrefixes: perLink.flatMap((entry) =>
        entry.partialPrefix === null ? [] : [entry.partialPrefix],
      ),
      skippedPrefixes: perLink.flatMap((entry) =>
        entry.skippedPrefix === null ? [] : [entry.skippedPrefix],
      ),
      unreachableEnvironmentIds: perLink.flatMap((entry) =>
        entry.unreachableEnvironmentId === null ? [] : [entry.unreachableEnvironmentId],
      ),
    };
  },
);

/** Poll only already-authorized T3 links; never create a connection or change credentials. */
export const readRemoteWorkers = Effect.fn("SuperAgent.readRemoteWorkers")(function* (
  links: Pick<PeerLinks["Service"], "enabled" | "names">,
  peers: PeerMcpClient["Service"],
  options?: ReadRemoteWorkersOptions,
) {
  return (yield* readRemoteWorkersDetailed(links, peers, options)).workers;
});
