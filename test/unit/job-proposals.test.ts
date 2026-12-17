import { createHmac } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SELF_REVIEW_KIND } from "../../lib/self-review/rules.ts";
import type { Proposal } from "../../lib/tasks/job-proposal-draft.ts";

const state = vi.hoisted(() => ({
  proposals: new Map<string, Record<string, unknown>>(),
  users: new Map<string, { id: string; slackId: string; name: string; role: string }>(),
  takenNames: new Set<string>(),
  channelMembers: new Map<string, string[]>(),
  nextProposalSeq: 1,
  beforeWrite: null as ((row: Record<string, unknown>) => void) | null,
}));

const mocks = vi.hoisted(() => ({
  slackPost: vi.fn(async (endpoint: string, _body?: Record<string, unknown>) => ({
    ok: true as const,
    body: { ts: endpoint === "chat.postMessage" ? "200.1" : undefined },
  })),
  resolveChannel: vi.fn(async (id: string) =>
    id === "missing"
      ? { ok: false as const, error: "channel_not_found" }
      : { ok: true as const, id: /^[CGD]/.test(id) ? id : "C_RESOLVED" },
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
    nextCheckAt: new Date("2026-12-18T08:00:00Z"),
    ...input,
  })),
  scheduleFirstCheck: vi.fn(async (task: Record<string, unknown>) => ({
    ...task,
    nextCheckAt: new Date("2026-12-18T08:00:00Z"),
  })),
  resolveAccess: vi.fn(async () => ({ readableLevels: ["internal"], writeAccess: ["internal"] })),
}));

const matcher = vi.hoisted(() => ({ rows: (_where: unknown): Record<string, unknown>[] => [] }));

const dbMock = vi.hoisted(() => {
  const executor = {
    select: () => ({
      from: () => ({
        where: (where: unknown) => {
          const rows = async () => matcher.rows(where).map((row) => ({ ...row }));
          return { limit: async (count: number) => (await rows()).slice(0, count), orderBy: rows };
        },
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            const taken = [...state.proposals.values()].some(
              (row) =>
                row.status === "pending" &&
                row.ownerUserId === values.ownerUserId &&
                row.channelId === values.channelId &&
                row.threadTs === values.threadTs,
            );
            if (taken) return [];
            const id = `00000000-0000-4000-8000-00000000000${state.nextProposalSeq++}`;
            const row = {
              id,
              status: "pending",
              revision: 0,
              messageTs: null,
              createdEntityId: null,
              decidedByUserId: null,
              decidedAt: null,
              insertedAt: new Date("2026-12-17T10:00:00Z"),
              updatedAt: new Date("2026-12-17T10:00:00Z"),
              ...values,
            };
            state.proposals.set(id, row);
            return [{ ...row }];
          },
        }),
      }),
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: (where: unknown) => ({
          returning: async () => {
            const hook = state.beforeWrite;
            state.beforeWrite = null;
            if (hook) for (const row of state.proposals.values()) hook(row);
            const rows = matcher.rows(where);
            for (const row of rows) Object.assign(row, patch);
            return rows.map((row) => ({ ...row }));
          },
        }),
      }),
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(executor),
  };
  return executor;
});

matcher.rows = (where) => {
  const { sql, params } = new PgDialect().sqlToQuery(where as SQL);
  const conditions = [...sql.matchAll(/"job_proposals"\."(\w+)" (?:= \$(\d+)|is null)/g)].map(([, column, param]) => ({
    key: column.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase()),
    value: param ? params[Number(param) - 1] : null,
  }));
  return [...state.proposals.values()].filter((row) => conditions.every(({ key, value }) => row[key] === value));
};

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
  cronProblem,
  handleProposalAction,
  handleProposalSubmission,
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
    revision: 0,
    createdEntityId: null,
    decidedByUserId: null,
    decidedAt: null,
    insertedAt: new Date("2026-12-17T10:00:00Z"),
    updatedAt: new Date("2026-12-17T10:00:00Z"),
    ...overrides,
  }) as Proposal;

const toolCtx = (userId: string, kind = "slack") => ({
  toolName: "propose-job",
  session: {
    id: "s1",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind, readableLevels: ["internal"], writeAccess: ["internal"], channelId: "C1", threadTs: "100.1" },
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
  state.beforeWrite = null;
  state.proposals = new Map();
  state.nextProposalSeq = 1;
  state.takenNames = new Set();
  state.users = new Map([
    ["franek", { id: "franek", slackId: "U_FRANEK", name: "Franciszek Madej", role: "member" }],
    ["natalia", { id: "natalia", slackId: "U_NATALIA", name: "Natalia", role: "member" }],
    ["admin", { id: "admin", slackId: "U_ADMIN", name: "Admin", role: "admin" }],
  ]);
  state.channelMembers = new Map([
    ["C_TEAM", ["U_FRANEK", "U_ADMIN"]],
    ["D_DM1", ["U_FRANEK"]],
  ]);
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

  it("validates recurring modal submissions and returns inline response_action errors through interactivity", async () => {
    const modal = proposalModal(makeProposal());
    expect(modal.callback_id).toBe(JOB_PROPOSAL_MODAL_CALLBACK_ID);
    expect(cronProblem("0 9 * * 1", "America/New_York")).toBeNull();
    expect(cronProblem("0 8-20 * * *", "America/New_York")).toContain("uruchomień dziennie");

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

  it("validates task modal fields and handles malformed private_metadata without throwing", () => {
    const badTask = readProposalSubmission({
      view: {
        private_metadata: JSON.stringify({ proposalId: PROPOSAL_ID, kind: "task" }),
        state: {
          values: {
            job_proposal_check_every_minutes: { input: { value: "5" } },
            job_proposal_max_checks: { input: { value: "999" } },
            job_proposal_deadline: { input: { value: "not-a-date" } },
          },
        },
      },
    });
    expect("errors" in badTask).toBe(true);
    if ("errors" in badTask) {
      expect(badTask.errors.job_proposal_check_every_minutes).toBeDefined();
      expect(badTask.errors.job_proposal_max_checks).toBeDefined();
      expect(badTask.errors.job_proposal_deadline).toBeDefined();
    }

    const pastDeadline = readProposalSubmission({
      view: {
        private_metadata: JSON.stringify({ proposalId: PROPOSAL_ID, kind: "task" }),
        state: {
          values: {
            job_proposal_deadline: { input: { value: "2020-01-01 10:00" } },
          },
        },
      },
    });
    expect("errors" in pastDeadline).toBe(true);
    if ("errors" in pastDeadline) {
      expect(pastDeadline.errors.job_proposal_deadline).toContain("przyszłości");
    }

    const malformed = readProposalSubmission({ view: { private_metadata: "{not-json" } });
    expect("errors" in malformed).toBe(true);
    if ("errors" in malformed) expect(malformed.errors.job_proposal_title).toBeDefined();
  });

  it("handles modal submission happy path and notifies user via ephemeral on async failure", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    await handleProposalSubmission(
      { user: { id: "U_FRANEK" }, view: { private_metadata: JSON.stringify({ proposalId: proposal.id, kind: "recurring" }) } },
      { proposalId: proposal.id, changes: { title: "Updated Title" } },
    );
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "C1", ts: "200.1" }));
    expect((state.proposals.get(proposal.id)?.draft as Record<string, unknown>).title).toBe("Updated Title");

    mocks.slackPost.mockClear();
    state.takenNames.add("taken_slug");
    await handleProposalSubmission(
      {
        user: { id: "U_FRANEK" },
        view: { private_metadata: JSON.stringify({ proposalId: proposal.id, kind: "recurring", channelId: "C1", threadTs: "100.1" }) },
      },
      { proposalId: proposal.id, changes: { name: "taken_slug" } },
    );
    expect(mocks.slackPost).toHaveBeenCalledWith(
      "chat.postEphemeral",
      expect.objectContaining({
        channel: "C1",
        thread_ts: "100.1",
        user: "U_FRANEK",
        text: expect.stringContaining("taken_slug"),
      }),
    );
  });
});

describe("proposal permissions, confirmation idempotency, and lifecycle", () => {
  it("allows owner and admin, refuses others on confirm, edit, and cancel with ephemeral message", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    expect(canEditProposal(proposal, state.users.get("franek"))).toBe(true);
    expect(canEditProposal(proposal, state.users.get("admin"))).toBe(true);
    expect(canEditProposal(proposal, state.users.get("natalia"))).toBe(false);

    for (const actionId of [JOB_PROPOSAL_CONFIRM_ACTION_ID, JOB_PROPOSAL_EDIT_ACTION_ID, JOB_PROPOSAL_CANCEL_ACTION_ID]) {
      mocks.slackPost.mockClear();
      await handleProposalAction({
        user: { id: "U_NATALIA" },
        channel: { id: "C1" },
        message: { ts: "200.1", thread_ts: "100.1" },
        trigger_id: "trig-1",
        actions: [{ action_id: actionId, value: proposal.id }],
      });
      expect(mocks.slackPost).toHaveBeenCalledWith("chat.postEphemeral", expect.objectContaining({ channel: "C1", user: "U_NATALIA" }));
    }
    expect(mocks.insertRecurringReminder).not.toHaveBeenCalled();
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

  it("handles transactional race conflicts cleanly (stale edit vs concurrent confirm)", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    state.beforeWrite = (row) => Object.assign(row, { revision: 1 });
    const stale = await confirmJobProposal(proposal.id, "franek");
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.reason).toBe("stale");
      expect(stale.error).toContain("zmieniona");
    }
    expect(mocks.insertRecurringReminder).not.toHaveBeenCalled();

    state.beforeWrite = (row) => Object.assign(row, { status: "created" });
    const raced = await confirmJobProposal(proposal.id, "franek");
    expect(raced.ok).toBe(false);
    if (!raced.ok) expect(raced.reason).toBe("already_decided");
    expect(mocks.insertRecurringReminder).not.toHaveBeenCalled();
  });

  it("re-merges an edit over a concurrent one made in the same second", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);
    state.beforeWrite = (row) =>
      Object.assign(row, { revision: 1, draft: { ...(row.draft as Record<string, unknown>), goal: "Concurrent goal" } });
    const result = await updateJobProposal(proposal.id, "franek", { title: "New title" });
    expect(result.ok).toBe(true);
    expect(state.proposals.get(proposal.id)).toMatchObject({ revision: 2, draft: { title: "New title", goal: "Concurrent goal" } });
  });

  it("does not replace a draft edited while it is re-proposed", async () => {
    state.proposals.set(PROPOSAL_ID, makeProposal() as unknown as Record<string, unknown>);
    state.beforeWrite = (row) => Object.assign(row, { revision: 1 });
    const result = await proposeJob({
      ownerUserId: "franek",
      channelId: "C1",
      threadTs: "100.1",
      kind: "recurring",
      draft: { ...recurringDraft(), title: "Replacement" },
    });
    expect(result.ok).toBe(false);
    expect(state.proposals.get(PROPOSAL_ID)).toMatchObject({ draft: { title: "Weekly AI usage report" } });
  });

  it.each(["recurring", "task"] as const)("still refreshes the card when scheduling a confirmed %s fails", async (kind) => {
    const proposal = makeProposal(kind === "task" ? { kind, draft: taskDraft() } : {});
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);
    mocks.scheduleReminder.mockRejectedValueOnce(new Error("db down"));
    mocks.scheduleFirstCheck.mockRejectedValueOnce(new Error("db down"));
    const result = await confirmJobProposal(proposal.id, "franek");
    expect(result.ok && result.firstRunAt).toBeInstanceOf(Date);
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ ts: "200.1" }));
    mocks.scheduleReminder.mockReset().mockResolvedValue(1);
    mocks.scheduleFirstCheck.mockReset().mockImplementation(async (task) => task as never);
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

describe("propose-job, update-job-proposal tools, access refusals, and prompt injection", () => {
  it("refuses DM notify_channel, non-member channels, and target_channel without target_thread_ts", async () => {
    const dmNotify = await proposeJob({
      ownerUserId: "franek",
      channelId: "C1",
      threadTs: "100.1",
      kind: "recurring",
      draft: { ...recurringDraft(), notify_channel: "D_DM1" },
    });
    expect(dmNotify.ok).toBe(false);
    if (!dmNotify.ok) expect(dmNotify.errors?.notify_channel).toContain("DM");

    const notMember = await proposeJob({
      ownerUserId: "natalia",
      channelId: "C1",
      threadTs: "100.1",
      kind: "recurring",
      draft: { ...recurringDraft(), notify_channel: "C_TEAM" },
    });
    expect(notMember.ok).toBe(false);

    const missingThread = await proposeJob({
      ownerUserId: "franek",
      channelId: "C1",
      threadTs: "100.1",
      kind: "task",
      draft: { ...taskDraft(), target_channel: "C_TEAM", target_thread_ts: null },
    });
    expect(missingThread.ok).toBe(false);
    if (!missingThread.ok) expect(missingThread.errors?.target_thread_ts).toBeDefined();

    const targetNotMember = await proposeJob({
      ownerUserId: "natalia",
      channelId: "C1",
      threadTs: "100.1",
      kind: "task",
      draft: { ...taskDraft(), target_channel: "C_TEAM", target_thread_ts: "100.2" },
    });
    expect(targetNotMember.ok).toBe(false);
    if (!targetNotMember.ok) expect(targetNotMember.errors?.target_channel).toBeDefined();
  });

  it("does not overwrite another user's pending proposal when an admin calls propose-job", async () => {
    const existing = makeProposal({ ownerUserId: "franek" });
    state.proposals.set(existing.id, existing as unknown as Record<string, unknown>);

    const adminProposal = await proposeJob({
      ownerUserId: "admin",
      channelId: "C1",
      threadTs: "100.1",
      kind: "recurring",
      draft: { ...recurringDraft(), name: "admin_own_job", title: "Admin's own job" },
    });
    expect(adminProposal.ok).toBe(true);
    if (adminProposal.ok) {
      expect(adminProposal.replaced).toBe(false);
      expect(adminProposal.proposal.ownerUserId).toBe("admin");
    }
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ channel: "C1" }));
  });

  it("posts card, updates existing pending card in place, refuses self-review, and injects prompt", async () => {
    expect(await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek", SELF_REVIEW_KIND))).toContain(
      "Self-review",
    );
    expect(await updateProposalTool.execute({ action: "cancel" }, toolCtx("franek", SELF_REVIEW_KIND))).toContain("Self-review");

    const posted = await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek"));
    expect(posted).toContain("Posted the proposal card");
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ channel: "C1", thread_ts: "100.1" }));

    const prompt = await pendingProposalPrompt("C1:100.1", "franek");
    expect(prompt).toContain("[Pending job proposals in this thread]");
    expect(prompt).toContain("Weekly AI usage report");

    mocks.slackPost.mockClear();
    const updated = await updateProposalTool.execute({ action: "update", cron: "0 10 * * 1" }, toolCtx("franek"));
    expect(updated).toContain("Updated proposal");
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "C1", ts: "200.1" }));

    const deniedEdit = await updateJobProposal(PROPOSAL_ID, "natalia", { title: "Hijacked" });
    expect(deniedEdit.ok).toBe(false);
    if (!deniedEdit.ok) expect(deniedEdit.reason).toBe("forbidden");
  });

  it("acts only on the person's own proposal unless proposal_id names another one", async () => {
    const other = makeProposal();
    const own = makeProposal({
      id: "00000000-0000-4000-8000-000000000002",
      ownerUserId: "admin",
      messageTs: "201.1",
      draft: { ...recurringDraft(), name: "admin_job", title: "Admin job" },
    });
    state.proposals.set(other.id, other as unknown as Record<string, unknown>);

    expect(await updateProposalTool.execute({ action: "confirm" }, toolCtx("admin"))).toContain("no pending job proposal of their own");
    expect(state.proposals.get(other.id)?.status).toBe("pending");

    state.proposals.set(own.id, own as unknown as Record<string, unknown>);
    const prompt = await pendingProposalPrompt("C1:100.1", "admin");
    expect(prompt).toContain(`${other.id}, owner: Franciszek Madej`);
    expect(prompt).toContain(`${own.id}, owner: the person writing to you now`);

    expect(await updateProposalTool.execute({ action: "confirm" }, toolCtx("admin"))).toContain(own.id);
    expect(state.proposals.get(own.id)?.status).toBe("created");
    expect(state.proposals.get(other.id)?.status).toBe("pending");

    for (const action of ["update", "confirm", "cancel"]) {
      const input = { action, proposal_id: other.id, ...(action === "update" ? { title: "Hijacked" } : {}) };
      expect(await updateProposalTool.execute(input, toolCtx("natalia"))).toContain("Tylko autor propozycji albo admin");
    }
    expect(state.proposals.get(other.id)).toMatchObject({ status: "pending", draft: { title: "Weekly AI usage report" } });

    expect(await updateProposalTool.execute({ action: "confirm", proposal_id: other.id }, toolCtx("admin"))).toContain(other.id);
    expect(state.proposals.get(other.id)?.status).toBe("created");
  });

  it.each(["trigger", "task"])("refuses to confirm in a %s run", async (kind) => {
    state.proposals.set(PROPOSAL_ID, makeProposal() as unknown as Record<string, unknown>);
    const result = await updateProposalTool.execute({ action: "confirm", proposal_id: PROPOSAL_ID }, toolCtx("franek", kind));
    expect(result).toContain("only by a person");
    expect(state.proposals.get(PROPOSAL_ID)?.status).toBe("pending");
  });

  it("posts one card for parallel propose-job calls", async () => {
    await Promise.all([1, 2].map(() => proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek"))));
    expect(mocks.slackPost.mock.calls.filter(([endpoint]) => endpoint === "chat.postMessage")).toHaveLength(1);
    expect(state.proposals.size).toBe(1);
  });

  it("submits only the fields edited in the modal", () => {
    const { blocks, private_metadata } = proposalModal(makeProposal());
    const values = Object.fromEntries(
      blocks
        .filter((block: Record<string, unknown>) => block.type === "input")
        .map((block: Record<string, never>) => {
          const element = block.element as { action_id: string; initial_value?: string };
          const value = block.block_id === "job_proposal_title" ? "Edited" : (element.initial_value ?? null);
          return [block.block_id, { [element.action_id]: { value } }];
        }),
    );
    expect(readProposalSubmission({ view: { private_metadata, blocks, state: { values } } })).toEqual({
      submission: { proposalId: PROPOSAL_ID, changes: { title: "Edited" } },
    });
  });

  it("propose-job refuses outside a thread and for channels the person is not in", async () => {
    const outside = toolCtx("franek", "trigger");
    Object.assign(outside.session.auth.current.attributes, { channelId: "", threadTs: "" });
    expect(await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, outside)).toContain("interactive Slack conversation");
    const foreignChannel = { kind: "recurring", ...recurringDraft(), notify_channel: "C_TEAM" };
    expect(await proposeTool.execute(foreignChannel, toolCtx("natalia"))).toContain("nie należy do kanału");
    expect(state.proposals.size).toBe(0);
    expect(mocks.slackPost).not.toHaveBeenCalled();
  });
});
