import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "../../lib/tasks/job-proposal-draft.ts";

const state = vi.hoisted(() => ({
  proposals: new Map<string, Record<string, unknown>>(),
  users: new Map<string, { id: string; slackId: string; name: string; role: string }>(),
  takenNames: new Set<string>(),
  channelMembers: new Map<string, string[]>(),
  nextProposalSeq: 1,
}));

const mocks = vi.hoisted(() => ({
  slackPost: vi.fn(async (endpoint: string, _body?: Record<string, unknown>) => ({
    ok: true as const,
    body: { ts: endpoint === "chat.postMessage" ? "200.1" : undefined },
  })),
  resolveChannel: vi.fn(async (id: string) =>
    id === "missing"
      ? { ok: false as const, error: "channel_not_found" }
      : { ok: true as const, id: id.startsWith("C") ? id : "C_RESOLVED" },
  ),
  fetchUserName: vi.fn(async (id: string) => (id === "U_EXT" ? "External Person" : null)),
  insertRecurringReminder: vi.fn(async (_tx: unknown, userId: string, attrs: Record<string, unknown>) => ({
    id: "00000000-0000-4000-8000-000000000101",
    userId,
    enabled: true,
    ...attrs,
  })),
  announceReminderCreated: vi.fn(),
  scheduleReminder: vi.fn(async () => 1),
  upsertJobRecord: vi.fn(async () => ({})),
  insertTask: vi.fn(async (_tx: unknown, input: Record<string, unknown>) => ({
    id: "00000000-0000-4000-8000-000000000202",
    checks: 0,
    nextCheckAt: null,
    ...input,
  })),
  scheduleFirstCheck: vi.fn(async (task: Record<string, unknown>) => ({
    ...task,
    nextCheckAt: new Date("2026-12-18T08:00:00Z"),
  })),
  resolveAccess: vi.fn(async () => ({ readableLevels: ["internal"], writeAccess: ["internal"] })),
}));

const dbMock = vi.hoisted(() => {
  let pendingUpdateIds: string[] = [];

  const selectChain = (mode: "byId" | "pendingThread") => ({
    where: () => ({
      limit: async () => {
        if (mode === "byId") return [...state.proposals.values()].slice(0, 1);
        return [...state.proposals.values()].filter((p) => p.status === "pending").slice(0, 1);
      },
      orderBy: () => ({
        limit: async () => [...state.proposals.values()].filter((p) => p.status === "pending").slice(0, 1),
      }),
    }),
  });

  const makeExecutor = () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [...state.proposals.values()].slice(0, 1),
          orderBy: () => ({
            limit: async () => [...state.proposals.values()].filter((p) => p.status === "pending").slice(0, 1),
          }),
        }),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          const id = `00000000-0000-4000-8000-00000000000${state.nextProposalSeq++}`;
          const row = {
            id,
            status: "pending",
            messageTs: null,
            createdEntityId: null,
            decidedByUserId: null,
            decidedAt: null,
            insertedAt: new Date("2026-12-17T10:00:00Z"),
            updatedAt: new Date("2026-12-17T10:00:00Z"),
            ...values,
          };
          state.proposals.set(id, row);
          return [row];
        },
      }),
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            const target = [...state.proposals.values()][0];
            if (!target) return [];
            if (patch.status === "created" || patch.status === "cancelled") {
              if (target.status !== "pending") return [];
            }
            if (pendingUpdateIds.includes(String(target.id)) && patch.status === "created") {
              return [];
            }
            Object.assign(target, patch);
            return [target];
          },
        }),
      }),
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(makeExecutor()),
    _setBlockedIds: (ids: string[]) => {
      pendingUpdateIds = ids;
    },
    _selectChain: selectChain,
  });

  return makeExecutor();
});

vi.mock("../../lib/db/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/db/index.ts")>();
  return { ...actual, db: dbMock };
});
vi.mock("../../lib/accounts.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/accounts.ts")>();
  return {
    ...actual,
    getUser: vi.fn(async (id: string) => state.users.get(id) ?? null),
    getUserBySlackId: vi.fn(async (slackId: string) => [...state.users.values()].find((u) => u.slackId === slackId) ?? null),
  };
});
vi.mock("../../lib/slack/api.ts", () => ({
  post: mocks.slackPost,
  resolveChannel: mocks.resolveChannel,
  fetchUserName: mocks.fetchUserName,
}));
vi.mock("../../lib/slack/membership.ts", () => ({
  isChannelMember: vi.fn(async (channelId: string, slackUserId: string) =>
    (state.channelMembers.get(channelId) ?? []).includes(slackUserId),
  ),
}));
vi.mock("../../lib/memory/reminders.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/memory/reminders.ts")>();
  return {
    ...actual,
    getRecurringReminderByName: vi.fn(async (name: string) => (state.takenNames.has(name) ? { id: "taken", name } : null)),
    insertRecurringReminder: mocks.insertRecurringReminder,
    announceReminderCreated: mocks.announceReminderCreated,
  };
});
vi.mock("../../lib/schedulers.ts", () => ({ scheduleReminder: mocks.scheduleReminder }));
vi.mock("../../lib/tasks/job-records.ts", () => ({ upsertJobRecord: mocks.upsertJobRecord }));
vi.mock("../../lib/tasks/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tasks/index.ts")>();
  return {
    ...actual,
    insertTask: mocks.insertTask,
    scheduleFirstCheck: mocks.scheduleFirstCheck,
  };
});
vi.mock("../../lib/memory/access.ts", () => ({ resolveAccess: mocks.resolveAccess }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
vi.mock("../../lib/config.ts", () => ({ config: { slackSigningSecret: "test-secret" } }));

const {
  canEditProposal,
  cancelJobProposal,
  confirmJobProposal,
  handleProposalAction,
  JOB_PROPOSAL_CANCEL_ACTION_ID,
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_MODAL_CALLBACK_ID,
  pendingProposalPrompt,
  proposalBlocks,
  proposalModal,
  proposeJob,
  readProposalSubmission,
  updateJobProposal,
} = await import("../../lib/tasks/job-proposals.ts");
const { interceptInteractivity } = await import("../../lib/slack/interactivity.ts");

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const proposeTool = (await import("../../agent/tools/propose-job.ts")).default as unknown as Tool;
const updateProposalTool = (await import("../../agent/tools/update-job-proposal.ts")).default as unknown as Tool;

const PROPOSAL_ID = "00000000-0000-4000-8000-000000000001";

const recurringDraft = () => ({
  title: "Weekly AI usage report",
  goal: "Collect weekly AI usage from developers",
  success_criteria: "All active developers reported or marked on leave",
  instructions: "Check job records and DM due developers with send-dm.",
  budget_summary: "1 run/day max, Sonnet in background",
  target_people: ["U_FRANEK", "U_EXT"],
  notify_channel: null,
  name: "ai_usage_report",
  cron: "0 9 * * 1",
  timezone: "Europe/Warsaw",
  initial_records: [{ record_key: "victoria", label: "Victoria", data: { reset: "Thu" } }],
});

const taskDraft = () => ({
  title: "Collect holiday plans",
  goal: "Know who works between Dec 24 and Dec 31",
  success_criteria: "Everyone on the list answered",
  instructions: "Ask in thread and follow up by DM.",
  budget_summary: "Max 5 checks, workdays 8-18, Sonnet",
  target_people: ["Victoria"],
  notify_channel: null,
  check_every_minutes: 120,
  max_checks: 5,
  first_check_at: null,
  deadline: "2027-01-10T12:00:00Z",
  target_channel: null,
  target_thread_ts: null,
});

const makeProposal = (overrides: Partial<Proposal> = {}): Proposal =>
  ({
    id: PROPOSAL_ID,
    kind: "recurring",
    status: "pending",
    ownerUserId: "franek",
    channelId: "C1",
    threadTs: "100.1",
    messageTs: "200.1",
    draft: recurringDraft(),
    createdEntityId: null,
    decidedByUserId: null,
    decidedAt: null,
    insertedAt: new Date("2026-12-17T10:00:00Z"),
    updatedAt: new Date("2026-12-17T10:00:00Z"),
    ...overrides,
  }) as Proposal;

const toolCtx = (userId: string) => ({
  toolName: "propose-job",
  session: {
    id: "s1",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind: "slack", readableLevels: ["internal"], writeAccess: ["internal"], channelId: "C1", threadTs: "100.1" },
      },
      initiator: null,
    },
  },
});

function signedSlackRequest(payload: Record<string, unknown>) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", "test-secret").update(`v0:${ts}:${body}`).digest("hex")}`;
  return {
    body,
    headers: new Headers({
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.proposals = new Map();
  state.nextProposalSeq = 1;
  state.takenNames = new Set();
  state.users = new Map([
    ["franek", { id: "franek", slackId: "U_FRANEK", name: "Franciszek Madej", role: "member" }],
    ["natalia", { id: "natalia", slackId: "U_NATALIA", name: "Natalia", role: "member" }],
    ["admin", { id: "admin", slackId: "U_ADMIN", name: "Admin", role: "admin" }],
  ]);
  state.channelMembers = new Map([["C_TEAM", ["U_FRANEK", "U_ADMIN"]]]);
});

describe("proposal card & modal rendering and validation", () => {
  it("renders pending card with 3 buttons, and strips buttons on created/cancelled", () => {
    const pending = proposalBlocks(makeProposal(), { names: new Map([["U_FRANEK", "Franciszek Madej"]]) });
    const actions = pending.find((block) => block.type === "actions");
    expect(actions?.elements.map((el: Record<string, unknown>) => el.action_id)).toEqual([
      JOB_PROPOSAL_CONFIRM_ACTION_ID,
      JOB_PROPOSAL_EDIT_ACTION_ID,
      JOB_PROPOSAL_CANCEL_ACTION_ID,
    ]);
    expect(JSON.stringify(pending)).not.toContain("<@U_FRANEK>");
    expect(JSON.stringify(pending)).toContain("Franciszek Madej");

    const created = proposalBlocks(makeProposal({ status: "created", createdEntityId: "ent-1" }), {
      firstRunAt: new Date("2026-12-21T08:00:00Z"),
    });
    expect(created.find((block) => block.type === "actions")).toBeUndefined();
    expect(JSON.stringify(created)).toContain("Utworzono");
    expect(JSON.stringify(created)).toContain("ent-1");

    const cancelled = proposalBlocks(makeProposal({ status: "cancelled" }));
    expect(cancelled.find((block) => block.type === "actions")).toBeUndefined();
    expect(JSON.stringify(cancelled)).toContain("Anulowano");
  });

  it("validates modal submissions and returns inline response_action errors through interactivity", async () => {
    const modal = proposalModal(makeProposal());
    expect(modal.callback_id).toBe(JOB_PROPOSAL_MODAL_CALLBACK_ID);

    const badPayload = {
      type: "view_submission",
      user: { id: "U_FRANEK" },
      view: {
        callback_id: JOB_PROPOSAL_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ proposalId: PROPOSAL_ID, kind: "recurring" }),
        state: {
          values: {
            job_proposal_cron: { input: { value: "0 8-20 * * *" } },
            job_proposal_name: { input: { value: "Bad Name!" } },
          },
        },
      },
    };
    const read = readProposalSubmission(badPayload);
    expect("errors" in read).toBe(true);
    if ("errors" in read) {
      expect(read.errors.job_proposal_cron).toBeDefined();
      expect(read.errors.job_proposal_name).toBeDefined();
    }

    const { headers, body } = signedSlackRequest(badPayload);
    const intercepted = interceptInteractivity(headers, body);
    expect(intercepted).not.toBeNull();
    const json = await intercepted!.response.json();
    expect(json.response_action).toBe("errors");
    expect(json.errors.job_proposal_cron).toBeDefined();
  });
});

describe("proposal permissions, confirmation idempotency, and lifecycle", () => {
  it("allows owner and admin, refuses others with ephemeral message", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    expect(canEditProposal(proposal, state.users.get("franek"))).toBe(true);
    expect(canEditProposal(proposal, state.users.get("admin"))).toBe(true);
    expect(canEditProposal(proposal, state.users.get("natalia"))).toBe(false);

    await handleProposalAction({
      user: { id: "U_NATALIA" },
      channel: { id: "C1" },
      message: { ts: "200.1", thread_ts: "100.1" },
      trigger_id: "trig-1",
      actions: [{ action_id: JOB_PROPOSAL_CONFIRM_ACTION_ID, value: proposal.id }],
    });
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postEphemeral", expect.objectContaining({ channel: "C1", user: "U_NATALIA" }));
    expect(mocks.insertRecurringReminder).not.toHaveBeenCalled();

    mocks.slackPost.mockClear();
    await handleProposalAction({
      user: { id: "U_NATALIA" },
      channel: { id: "C1" },
      message: { ts: "200.1", thread_ts: "100.1" },
      trigger_id: "trig-2",
      actions: [{ action_id: JOB_PROPOSAL_EDIT_ACTION_ID, value: proposal.id }],
    });
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postEphemeral", expect.objectContaining({ user: "U_NATALIA" }));
    expect(mocks.slackPost).not.toHaveBeenCalledWith("views.open", expect.anything());
  });

  it("confirms recurring proposal idempotently, seeds initial_records, schedules, and updates card", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    const first = await confirmJobProposal(proposal.id, "franek");
    expect(first.ok).toBe(true);
    expect(mocks.insertRecurringReminder).toHaveBeenCalledOnce();
    expect(mocks.upsertJobRecord).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000101",
      { recordKey: "victoria", label: "Victoria", data: { reset: "Thu" } },
      expect.anything(),
    );
    expect(mocks.announceReminderCreated).toHaveBeenCalledOnce();
    expect(mocks.scheduleReminder).toHaveBeenCalledOnce();
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "C1", ts: "200.1" }));

    const second = await confirmJobProposal(proposal.id, "franek");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("already_decided");
    expect(mocks.insertRecurringReminder).toHaveBeenCalledOnce();
  });

  it("confirms task proposal with maxChecks and schedules first check", async () => {
    const proposal = makeProposal({ kind: "task", draft: taskDraft() });
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    const res = await confirmJobProposal(proposal.id, "admin");
    expect(res.ok).toBe(true);
    expect(mocks.insertTask).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ maxChecks: 5, checkEveryMinutes: 120 }));
    expect(mocks.scheduleFirstCheck).toHaveBeenCalledOnce();
  });

  it("cancels a pending proposal and updates the card", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    const cancelled = await cancelJobProposal(proposal.id, "franek");
    expect(cancelled.ok).toBe(true);
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "C1", ts: "200.1" }));
  });
});

describe("propose-job, update-job-proposal tools, and prompt injection", () => {
  it("posts card, updates existing pending card in place, and refuses channel the owner is not in", async () => {
    const denied = await proposeJob({
      ownerUserId: "natalia",
      channelId: "C1",
      threadTs: "100.1",
      kind: "recurring",
      draft: { ...recurringDraft(), notify_channel: "C_TEAM" },
    });
    expect(denied.ok).toBe(false);

    const posted = await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek"));
    expect(posted).toContain("Posted the proposal card");
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ channel: "C1", thread_ts: "100.1" }));

    const prompt = await pendingProposalPrompt("C1:100.1");
    expect(prompt).toContain("[Pending job proposal in this thread]");
    expect(prompt).toContain("Weekly AI usage report");

    mocks.slackPost.mockClear();
    const updated = await updateProposalTool.execute({ action: "update", cron: "0 10 * * 1" }, toolCtx("franek"));
    expect(updated).toContain("Updated proposal");
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "C1", ts: "200.1" }));

    const deniedEdit = await updateJobProposal(PROPOSAL_ID, "natalia", { title: "Hijacked" });
    expect(deniedEdit.ok).toBe(false);
    if (!deniedEdit.ok) expect(deniedEdit.reason).toBe("forbidden");
  });
});
