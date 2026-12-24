import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import type { SuperAgentStore } from "./SuperAgentStore.ts";
import { emptyState, queryState, type State } from "./state.ts";
import { WORKER_COMPLETION_COALESCE_MS } from "./observations.ts";
import { makeSuperAgentObserver, SUPER_AGENT_FAST_POLL_MS } from "./SuperAgentObserver.ts";

const makeShell = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id,
  projectId: ProjectId.make("project:super"),
  title: `Thread ${id}`,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  modelSelection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: RunId.make("run:latest"),
  activeRunId: null,
  status: "completed",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  providerInstanceHistory: [],
  itemCount: 2,
  visibleItemCount: 2,
  createdAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(1_000),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  ...overrides,
});

const makeRemoteListItem = (overrides: Record<string, unknown> = {}) => ({
  threadId: ThreadId.make("thread:remote-main"),
  projectId: ProjectId.make("project:remote"),
  title: "Remote main",
  createdBy: "agent",
  creationSource: "mcp",
  status: "running",
  latestRunId: RunId.make("run:remote-1"),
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
  updatedAt: "2026-01-01T00:00:01.000Z",
  ...overrides,
});

const makeMemoryStore = (
  initial: State,
): { readonly store: SuperAgentStore["Service"]; readonly getState: () => State } => {
  let state = initial;
  const store = {
    workspace: "/test/super-agent",
    stored: Effect.sync(() => state),
    syncMemory: Effect.void,
    recordObservation: (value: State["observation"], expected?: State["observation"]) =>
      Effect.sync(() => {
        if (expected && state.observation !== expected) return false;
        state = { ...state, observation: value };
        return true;
      }),
    acknowledgeContinuation: () => Effect.void,
    acknowledgeNotice: () => Effect.void,
    bind: () => Effect.void,
    read: () => Effect.sync(() => queryState(state, {})),
    update: () => Effect.sync(() => queryState(state, {})),
    subscribe: (() => {
      throw new Error("unused");
    }) as SuperAgentStore["Service"]["subscribe"],
  } satisfies SuperAgentStore["Service"];
  return { store, getState: () => state };
};

const decodeMock = <S extends Schema.Decoder<unknown, never>>(schema: S, result: unknown) =>
  Schema.decodeUnknownEffect(schema)(result).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: "Invalid mock payload" }),
    ),
  );

it.effect(
  "observes remote completion and wakes manager even while activeRunId stays non-null (Antigravity background wait)",
  () =>
    Effect.gen(function* () {
      const managerId = ThreadId.make("super-agent-manager");
      const projectId = ProjectId.make("super-agent-project");
      const { store, getState } = makeMemoryStore({
        ...emptyState(),
        projectId,
        threadId: managerId,
      });
      const managerShell = makeShell(managerId, {
        activeRunId: RunId.make("run:long-background-wait"),
        status: "running",
      });
      let remoteStatus = "running";
      const sent: Array<ThreadManagementSendInput> = [];
      const peers: PeerMcpClient["Service"] = {
        call: (input) =>
          decodeMock(input.success, {
            projectId: null,
            currentThreadId: null,
            threads: [makeRemoteListItem({ status: remoteStatus })],
            nextCursor: null,
            total: 1,
          }),
      };
      const observer = makeSuperAgentObserver({
        links: {
          enabled: Effect.succeed(true),
          names: Effect.succeed([
            { environmentId: EnvironmentId.make("mac-mini"), label: "Mac mini" },
          ]),
        },
        peers,
        store,
        cron: { observe: Effect.succeed([]) },
        threads: {
          getThreadShell: (id) => Effect.succeed(id === managerId ? managerShell : null),
          listProjectThreads: () => Effect.succeed([]),
          sendToThread: (input) =>
            Effect.sync(() => {
              sent.push(input);
              return undefined as never;
            }),
        },
      });

      // Baseline tick: activeRunId is non-null, yet workerSignals still populates.
      yield* observer.tick();
      assert.isNotNull(getState().observation.workerSignals?.["mac-mini/thread:remote-main"]);
      assert.lengthOf(sent, 0);

      // Remote worker completes at t=5s -> enters short 3s coalesce window and schedules 3s sleep.
      yield* TestClock.adjust("5 seconds");
      remoteStatus = "completed";
      yield* observer.tick();
      assert.lengthOf(sent, 0);
      assert.strictEqual(yield* observer.nextSleepMs, WORKER_COMPLETION_COALESCE_MS);

      // At t=8s (within 10s end-to-end) -> dispatches with mode "auto" to wake active Antigravity run.
      yield* TestClock.adjust(`${WORKER_COMPLETION_COALESCE_MS} millis`);
      yield* observer.tick();
      assert.lengthOf(sent, 1);
      assert.strictEqual(sent[0]?.mode, "auto");
      assert.include(sent[0]?.text ?? "", "mac-mini/thread:remote-main");
      assert.isNull(getState().observation.pending);

      // Subsequent ticks do not duplicate the completed notification.
      yield* TestClock.adjust("5 seconds");
      yield* observer.tick();
      assert.lengthOf(sent, 1);
    }),
);

it.effect("wakes immediately on remote pendingRequestCount > 0 while status is still running", () =>
  Effect.gen(function* () {
    const managerId = ThreadId.make("super-agent-manager");
    const { store } = makeMemoryStore({
      ...emptyState(),
      projectId: ProjectId.make("super-agent-project"),
      threadId: managerId,
    });
    const managerShell = makeShell(managerId, {
      activeRunId: RunId.make("run:active"),
      status: "running",
    });
    let pendingCount = 0;
    let pendingId: RuntimeRequestId | null = null;
    const sent: Array<ThreadManagementSendInput> = [];
    const observer = makeSuperAgentObserver({
      links: {
        enabled: Effect.succeed(true),
        names: Effect.succeed([{ environmentId: EnvironmentId.make("vps"), label: "VPS" }]),
      },
      peers: {
        call: (input) =>
          decodeMock(input.success, {
            projectId: null,
            currentThreadId: null,
            threads: [
              makeRemoteListItem({
                status: "running",
                pendingRequestCount: pendingCount,
                pendingRequestId: pendingId,
              }),
            ],
            nextCursor: null,
            total: 1,
          }),
      },
      store,
      cron: { observe: Effect.succeed([]) },
      threads: {
        getThreadShell: (id) => Effect.succeed(id === managerId ? managerShell : null),
        listProjectThreads: () => Effect.succeed([]),
        sendToThread: (input) =>
          Effect.sync(() => {
            sent.push(input);
            return undefined as never;
          }),
      },
    });

    yield* observer.tick();
    assert.lengthOf(sent, 0);

    // Google login / secret card appears while thread status remains "running" -> immediate wake in same tick.
    yield* TestClock.adjust("5 seconds");
    pendingCount = 1;
    pendingId = RuntimeRequestId.make("secret:google-oauth");
    yield* observer.tick();
    assert.lengthOf(sent, 1);
    assert.include(sent[0]?.text ?? "", "secret:google-oauth");
  }),
);

it.effect(
  "still skips when manager has a pendingRuntimeRequest or is archived, and retries retained pending idempotently",
  () =>
    Effect.gen(function* () {
      const managerId = ThreadId.make("super-agent-manager");
      const { store, getState } = makeMemoryStore({
        ...emptyState(),
        projectId: ProjectId.make("super-agent-project"),
        threadId: managerId,
      });
      let managerShell = makeShell(managerId, {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req:manager-approval"),
          kind: "command",
          createdAt: DateTime.makeUnsafe(0),
        },
      });
      let failSend = true;
      const sentCommandIds: string[] = [];
      const observer = makeSuperAgentObserver({
        links: {
          enabled: Effect.succeed(true),
          names: Effect.succeed([{ environmentId: EnvironmentId.make("vps"), label: "VPS" }]),
        },
        peers: {
          call: (input) =>
            decodeMock(input.success, {
              projectId: null,
              currentThreadId: null,
              threads: [
                makeRemoteListItem({
                  status: "failed",
                }),
              ],
              nextCursor: null,
              total: 1,
            }),
        },
        store,
        cron: { observe: Effect.succeed([]) },
        threads: {
          getThreadShell: (id) => Effect.succeed(id === managerId ? managerShell : null),
          listProjectThreads: () => Effect.succeed([]),
          sendToThread: (input) => {
            sentCommandIds.push(input.commandId);
            return failSend
              ? Effect.fail(new Error("transient") as never)
              : Effect.succeed(undefined as never);
          },
        },
      });

      // Skipped while manager itself is waiting on a runtime request.
      yield* observer.tick();
      assert.isNull(getState().observation.workerSignals);
      assert.lengthOf(sentCommandIds, 0);

      // Once cleared, urgent remote failure records pending; failed send retains the exact commandId for retry.
      managerShell = makeShell(managerId);
      yield* observer.tick().pipe(Effect.ignore);
      assert.isNotNull(getState().observation.pending);
      assert.lengthOf(sentCommandIds, 1);
      assert.strictEqual(yield* observer.nextSleepMs, SUPER_AGENT_FAST_POLL_MS);

      // Next tick retries with the exact same commandId and clears pending on success.
      failSend = false;
      yield* observer.tick();
      assert.lengthOf(sentCommandIds, 2);
      assert.strictEqual(sentCommandIds[0], sentCommandIds[1]);
      assert.isNull(getState().observation.pending);
    }),
);
