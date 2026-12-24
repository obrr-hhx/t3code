import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { readRemoteWorkers, readRemoteWorkersDetailed } from "./remoteWorkers.ts";

const makeListItem = (overrides: Record<string, unknown> = {}) => ({
  threadId: ThreadId.make("thread:main"),
  projectId: ProjectId.make("project:one"),
  title: "Main worker",
  createdBy: "agent",
  creationSource: "mcp",
  status: "running",
  latestRunId: RunId.make("run:1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  parentThreadId: null,
  relationshipToParent: null,
  itemCount: 3,
  pendingRequestCount: 0,
  pendingRequestId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:01:00.000Z",
  ...overrides,
});

const makeReadResult = (overrides: Record<string, unknown> = {}) => ({
  thread: {
    threadId: ThreadId.make("thread:main"),
    projectId: ProjectId.make("project:one"),
    title: "Main worker",
    createdBy: "agent",
    creationSource: "mcp",
    status: "running",
    latestRunId: RunId.make("run:1"),
    activeRunId: RunId.make("run:1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5",
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: null,
    runCount: 1,
    itemCount: 4,
    pendingRequestCount: 0,
    archived: false,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:02:00.000Z",
    ...overrides,
  },
  recentRuns: [],
  items: [],
  nextPosition: null,
  hasMore: false,
});

const decodeMock = <S extends Schema.Decoder<unknown, never>>(schema: S, result: unknown) =>
  Schema.decodeUnknownEffect(schema)(result).pipe(
    Effect.mapError(
      () => new OrchestratorMcpFailure({ code: "invalid_request", message: "Invalid test page" }),
    ),
  );

it.effect(
  "pages existing authorized links without creating connections and excludes subagents",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly cursor: unknown; readonly includeSubagents: unknown }> = [];
      const peers: PeerMcpClient["Service"] = {
        call: (input) => {
          calls.push({
            cursor: input.arguments.cursor,
            includeSubagents: input.arguments.includeSubagents,
          });
          expect(input.tool).toBe("t3_thread_list");
          expect(input.limits.runtimeMode).toBe("approval-required");
          const result = {
            projectId: null,
            currentThreadId: null,
            threads:
              calls.length === 1
                ? [
                    makeListItem({ threadId: ThreadId.make("thread:main-1") }),
                    makeListItem({
                      threadId: ThreadId.make("thread:subagent:noisy-1"),
                      relationshipToParent: "subagent",
                      parentThreadId: ThreadId.make("thread:main-1"),
                    }),
                    makeListItem({
                      threadId: ThreadId.make("thread:subagent:noisy-2"),
                      relationshipToParent: null,
                    }),
                  ]
                : [],
            nextCursor: calls.length === 1 ? 100 : null,
            total: 3,
          };
          return decodeMock(input.success, result);
        },
      };
      const workers = yield* readRemoteWorkers(
        {
          enabled: Effect.succeed(true),
          names: Effect.succeed([{ environmentId: EnvironmentId.make("remote"), label: "Remote" }]),
        },
        peers,
      );
      expect(calls).toEqual([
        { cursor: 0, includeSubagents: false },
        { cursor: 100, includeSubagents: false },
      ]);
      expect(workers.map((w) => w.id)).toEqual(["remote/thread:main-1"]);
    }),
);

it.effect(
  "surfaces remote pendingRequestCount and pendingRequestId even while status is running",
  () =>
    Effect.gen(function* () {
      const peers: PeerMcpClient["Service"] = {
        call: (input) => {
          expect(input.tool).toBe("t3_thread_list");
          return decodeMock(input.success, {
            projectId: null,
            currentThreadId: null,
            threads: [
              makeListItem({
                threadId: ThreadId.make("thread:secret-card"),
                status: "running",
                pendingRequestCount: 1,
                pendingRequestId: RuntimeRequestId.make("secret:google-login"),
              }),
              makeListItem({
                threadId: ThreadId.make("thread:count-only"),
                status: "running",
                pendingRequestCount: 2,
                pendingRequestId: null,
                itemCount: 7,
              }),
              makeListItem({
                threadId: ThreadId.make("thread:clean"),
                status: "running",
                pendingRequestCount: 0,
                pendingRequestId: null,
              }),
            ],
            nextCursor: null,
            total: 3,
          });
        },
      };
      const workers = yield* readRemoteWorkers(
        {
          enabled: Effect.succeed(true),
          names: Effect.succeed([{ environmentId: EnvironmentId.make("remote"), label: "Remote" }]),
        },
        peers,
      );
      expect(workers).toMatchObject([
        { id: "remote/thread:secret-card", status: "running", pending: "secret:google-login" },
        { id: "remote/thread:count-only", status: "running", pending: "pending:2:7" },
        { id: "remote/thread:clean", status: "running", pending: null },
      ]);
    }),
);

it.effect(
  "falls back to t3_thread_read for active threads on older peers without pendingRequestCount",
  () =>
    Effect.gen(function* () {
      const tools: string[] = [];
      const peers: PeerMcpClient["Service"] = {
        call: (input) => {
          tools.push(input.tool);
          if (input.tool === "t3_thread_list") {
            const legacy = makeListItem({
              threadId: ThreadId.make("thread:legacy-running"),
              status: "running",
            });
            delete (legacy as Record<string, unknown>).pendingRequestCount;
            delete (legacy as Record<string, unknown>).pendingRequestId;
            return decodeMock(input.success, {
              projectId: null,
              currentThreadId: null,
              threads: [legacy],
              nextCursor: null,
              total: 1,
            });
          }
          expect(input.tool).toBe("t3_thread_read");
          return decodeMock(
            input.success,
            makeReadResult({
              threadId: ThreadId.make("thread:legacy-running"),
              status: "running",
              pendingRequestCount: 1,
              itemCount: 9,
            }),
          );
        },
      };
      const workers = yield* readRemoteWorkers(
        {
          enabled: Effect.succeed(true),
          names: Effect.succeed([{ environmentId: EnvironmentId.make("remote"), label: "Remote" }]),
        },
        peers,
      );
      expect(tools).toEqual(["t3_thread_list", "t3_thread_read"]);
      expect(workers).toMatchObject([
        { id: "remote/thread:legacy-running", status: "running", pending: "pending:1:9" },
      ]);
    }),
);

it.effect(
  "stops after page one in fast mode, preserves skipped peers, and reads tracked delegated workers",
  () =>
    Effect.gen(function* () {
      const calledEnvs: Array<{ readonly env: string; readonly tool: string }> = [];
      const peers: PeerMcpClient["Service"] = {
        call: (input) => {
          calledEnvs.push({ env: input.environmentId, tool: input.tool });
          if (input.tool === "t3_thread_list") {
            expect(input.arguments.limit).toBe(25);
            return decodeMock(input.success, {
              projectId: null,
              currentThreadId: null,
              threads: [makeListItem({ threadId: ThreadId.make("thread:recent") })],
              nextCursor: 25,
              total: 40,
            });
          }
          return decodeMock(
            input.success,
            makeReadResult({
              threadId: ThreadId.make("thread:delegated-goal"),
              status: "completed",
              pendingRequestCount: 0,
              itemCount: 6,
            }),
          );
        },
      };
      const result = yield* readRemoteWorkersDetailed(
        {
          enabled: Effect.succeed(true),
          names: Effect.succeed([
            { environmentId: EnvironmentId.make("fast-peer"), label: "Fast" },
            { environmentId: EnvironmentId.make("offline-peer"), label: "Offline" },
          ]),
        },
        peers,
        {
          fast: true,
          skipEnvironmentIds: new Set(["offline-peer"]),
          trackedByEnvironment: new Map([["fast-peer", [ThreadId.make("thread:delegated-goal")]]]),
        },
      );
      expect(calledEnvs).toEqual([
        { env: "fast-peer", tool: "t3_thread_list" },
        { env: "fast-peer", tool: "t3_thread_read" },
      ]);
      expect(result.partialPrefixes).toEqual(["fast-peer/"]);
      expect(result.skippedPrefixes).toEqual(["offline-peer/"]);
      expect(result.workers.map((w) => [w.id, w.status])).toEqual([
        ["fast-peer/thread:recent", "running"],
        ["fast-peer/thread:delegated-goal", "completed"],
      ]);
    }),
);

it.effect("reports a disconnected peer once as connection state and respects disabled links", () =>
  Effect.gen(function* () {
    const peers: PeerMcpClient["Service"] = {
      call: () =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "Offline" }),
        ),
    };
    const names = Effect.succeed([
      { environmentId: EnvironmentId.make("remote"), label: "Remote" },
    ]);
    expect(yield* readRemoteWorkers({ enabled: Effect.succeed(false), names }, peers)).toEqual([]);
    expect(yield* readRemoteWorkers({ enabled: Effect.succeed(true), names }, peers)).toMatchObject(
      [{ id: "remote/connection", status: "unreachable" }],
    );
  }),
);
