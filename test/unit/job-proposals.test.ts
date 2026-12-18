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
  respond: vi.fn(async (_url: string, _body: Record<string, unknown>) => true),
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
        where: (where: unknown) => {
          const run = async () => {
            const hook = state.beforeWrite;
            state.beforeWrite = null;
            if (hook) for (const row of state.proposals.values()) hook(row);
            const rows = matcher.rows(where);
            for (const row of rows) Object.assign(row, patch);
            return rows.map((row) => ({ ...row }));
          };
          return { returning: run, then: (done: (rows: unknown) => void, fail: (error: unknown) => void) => run().then(done, fail) };
        },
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
  respond: mocks.respond,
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
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl", name: "Polish" }) }));
vi.mock("../../lib/memory/access.ts", () => ({ resolveAccess: mocks.resolveAccess }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
vi.mock("../../lib/config.ts", () => ({ config: { slackSigningSecret: "test-secret" } }));

const {
  cancelJobProposal,
  confirmJobProposal,
  cronProblem,
  handleProposalAction,
  JOB_PROPOSAL_CANCEL_ACTION_ID,
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  pendingProposalPrompt,
  proposalBlocks,
  proposeJob,
  updateJobProposal,
} = await import("../../lib/tasks/job-proposals.ts");
const { proposalAnnouncement, proposalInputs, readProposalInputs } = await import("../../lib/tasks/job-proposal-card.ts");

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const proposeTool = (await import("../../agent/tools/propose-job.ts")).default as unknown as Tool;
const updateProposalTool = (await import("../../agent/tools/update-job-proposal.ts")).default as unknown as Tool;

const PROPOSAL_ID = "00000000-0000-4000-8000-000000000001";

const recurringDraft = () => ({
  title: "Weekly AI usage report",
  goal: "Collect weekly AI usage from developers",
  success_criteria: "All active developers reported or marked on leave",
  instructions: "Check job records and DM due developers with send-dm.",
  max_cost_usd: 1,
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
  max_cost_usd: 1,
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
    channelId: "D1",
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

const toolCtx = (userId: string, kind = "slack", channelId = "C1") => ({
  toolName: "propose-job",
  session: {
    id: "s1",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind, readableLevels: ["internal"], writeAccess: ["internal"], channelId, threadTs: "100.1" },
      },
      initiator: null,
    },
  },
});

const click = (actionId: string, value: string, slackUser = "U_FRANEK", channel = "C1") => ({
  user: { id: slackUser },
  channel: { id: channel },
  container: { thread_ts: "100.1", is_ephemeral: !channel.startsWith("D") },
  trigger_id: "trig-1",
  response_url: "https://hooks.slack.com/actions/1",
  actions: [{ action_id: actionId, value }],
});

const posts = (endpoint: string) => mocks.slackPost.mock.calls.filter(([name]) => name === endpoint).map(([, body]) => body!);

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

const typed = (proposal: Proposal, edits: Record<string, string>) =>
  Object.fromEntries(
    proposalInputs(proposal)
      .filter((block) => block.type === "input")
      .map((block) => {
        const field = String(block.block_id).replace(/^job_proposal_\d+_/, "");
        return [block.block_id, { input: { value: field in edits ? edits[field] : (block.element.initial_value ?? null) } }];
      }),
  );

describe("proposal card rendering and inline field validation", () => {
  it("renders a pending card with editable fields and 2 buttons, and read-only sections once decided", () => {
    const pending = proposalBlocks(makeProposal(), { names: new Map([["U_FRANEK", "Franciszek Madej"]]) });
    const actions = pending.find((block) => block.type === "actions");
    expect(actions?.elements.map((el: Record<string, unknown>) => el.action_id)).toEqual([
      JOB_PROPOSAL_CONFIRM_ACTION_ID,
      JOB_PROPOSAL_CANCEL_ACTION_ID,
    ]);
    const inputs = pending.filter((block) => block.type === "input").map((block) => block.block_id);
    expect(inputs).toContain("job_proposal_0_title");
    expect(inputs).toContain("job_proposal_0_cron");
    expect(JSON.stringify(pending)).toContain("poniedziałki o 9:00");
    expect(JSON.stringify(pending)).not.toContain("<@U_FRANEK>");
    expect(JSON.stringify(pending)).toContain("Franciszek Madej");
    expect(proposalInputs(makeProposal({ revision: 3 }))[0].block_id).toBe("job_proposal_3_title");

    const created = proposalBlocks(makeProposal({ status: "created", createdEntityId: "ent-1" }), {
      firstRunAt: new Date("2026-12-21T08:00:00Z"),
    });
    expect(created.find((block) => block.type === "actions")).toBeUndefined();
    expect(created.find((block) => block.type === "input")).toBeUndefined();
    expect(JSON.stringify(created)).toContain("Utworzono");
    expect(JSON.stringify(created)).toContain("ent-1");

    const cancelled = proposalBlocks(makeProposal({ status: "cancelled" }));
    expect(cancelled.find((block) => block.type === "actions")).toBeUndefined();
    expect(JSON.stringify(cancelled)).toContain("Anulowano");
  });

  it("reads only the edited fields and validates recurring and task values", () => {
    expect(cronProblem("0 9 * * 1", "America/New_York")).toBeNull();
    expect(cronProblem("0 8-20 * * *", "America/New_York")).toContain("uruchomień dziennie");

    const recurring = makeProposal();
    expect(readProposalInputs(recurring, typed(recurring, { title: "Edited" }))).toEqual({ changes: { title: "Edited" } });
    expect(readProposalInputs(recurring, {})).toEqual({ changes: {} });
    const bad = readProposalInputs(recurring, typed(recurring, { cron: "0 8-20 * * *", name: "Bad Name!" }));
    expect("errors" in bad && Object.keys(bad.errors).sort()).toEqual(["cron", "name"]);

    const task = makeProposal({ kind: "task", draft: taskDraft() } as Partial<Proposal>);
    const badTask = readProposalInputs(task, typed(task, { check_every_minutes: "5", max_checks: "999", deadline: "not-a-date" }));
    expect("errors" in badTask && Object.keys(badTask.errors).sort()).toEqual(["check_every_minutes", "deadline", "max_checks"]);
    const past = readProposalInputs(task, typed(task, { deadline: "2020-01-01 10:00" }));
    expect("errors" in past && past.errors.deadline).toContain("przyszłości");
    expect(readProposalInputs(task, typed(task, { max_checks: "" }))).toEqual({ changes: { max_checks: null } });
    expect(readProposalInputs(task, typed(task, { max_cost_usd: "0,5 $" }))).toEqual({ changes: { max_cost_usd: 0.5 } });
    for (const amount of ["", "dużo", "0", "500"]) {
      const read = readProposalInputs(task, typed(task, { max_cost_usd: amount }));
      expect("errors" in read && read.errors.max_cost_usd).toContain("dolarach");
    }
  });
});

describe("proposal permissions, confirmation idempotency, and lifecycle", () => {
  it.each(["U_NATALIA", "U_ADMIN"])("refuses clicks of %s, who is not the owner, without any details", async (slackUser) => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);
    for (const actionId of [JOB_PROPOSAL_CONFIRM_ACTION_ID, JOB_PROPOSAL_EDIT_ACTION_ID, JOB_PROPOSAL_CANCEL_ACTION_ID]) {
      await handleProposalAction({
        ...click(actionId, `${proposal.id}:0`, slackUser),
        state: { values: typed(proposal, { title: "Hijacked" }) },
      });
    }
    expect(mocks.slackPost.mock.calls.map(([endpoint]) => endpoint)).toEqual(Array(3).fill("chat.postEphemeral"));
    expect(JSON.stringify(mocks.slackPost.mock.calls)).not.toContain("Weekly AI");
    expect(mocks.respond).not.toHaveBeenCalled();
    expect(state.proposals.get(proposal.id)?.status).toBe("pending");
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
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "D1", ts: "200.1" }));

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
      expect(stale.error).toContain("zmieniła się");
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
      channelId: "D1",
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

    const res = await confirmJobProposal(proposal.id, "franek");
    expect(res.ok).toBe(true);
    expect(mocks.insertTask).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ maxChecks: 5, checkEveryMinutes: 120 }));
    expect(mocks.scheduleFirstCheck).toHaveBeenCalledOnce();
  });

  it("cancels a pending proposal and updates the card", async () => {
    const proposal = makeProposal();
    state.proposals.set(proposal.id, proposal as unknown as Record<string, unknown>);

    const cancelled = await cancelJobProposal(proposal.id, "franek");
    expect(cancelled.ok).toBe(true);
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.update", expect.objectContaining({ channel: "D1", ts: "200.1" }));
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
    const existing = makeProposal({ ownerUserId: "franek", channelId: "C1" });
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
    expect(mocks.slackPost).toHaveBeenCalledWith("chat.postEphemeral", expect.objectContaining({ channel: "C1" }));
  });

  it("shows the card in a DM as one message, updates it in place and refuses self-review", async () => {
    expect(await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek", SELF_REVIEW_KIND))).toContain(
      "Self-review",
    );
    expect(await updateProposalTool.execute({ action: "cancel" }, toolCtx("franek", SELF_REVIEW_KIND))).toContain("Self-review");

    const dm = toolCtx("franek", "slack", "D1");
    const result = await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, dm);
    expect(result).not.toContain("Other people read this channel");
    expect(posts("chat.postMessage")).toEqual([expect.objectContaining({ channel: "D1", thread_ts: "100.1" })]);
    expect(state.proposals.get(PROPOSAL_ID)?.messageTs).toBe("200.1");

    await updateProposalTool.execute({ action: "update", cron: "0 10 * * 1" }, dm);
    expect(posts("chat.update")).toEqual([expect.objectContaining({ channel: "D1", ts: "200.1" })]);
    expect(posts("chat.postEphemeral")).toHaveLength(0);
  });

  it("shows the card in a channel only to the owner, again after each edit, and never relies on its ts", async () => {
    const result = await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek"));
    expect(result).toContain("Other people read this channel");
    const first = posts("chat.postEphemeral");
    expect(first).toEqual([expect.objectContaining({ channel: "C1", thread_ts: "100.1", user: "U_FRANEK" })]);
    expect(JSON.stringify(first[0].blocks)).toContain(`${PROPOSAL_ID}:0`);
    expect(state.proposals.get(PROPOSAL_ID)?.messageTs).toBeNull();

    expect(await updateProposalTool.execute({ action: "update", title: "From chat" }, toolCtx("franek"))).not.toContain("From chat");
    expect(await updateProposalTool.execute({ action: "update", goal: "Second edit" }, toolCtx("franek"))).not.toContain("Second edit");
    await updateProposalTool.execute({ action: "show" }, toolCtx("franek"));
    const cards = posts("chat.postEphemeral").map((body) => JSON.stringify(body.blocks));
    expect(cards).toHaveLength(4);
    expect(cards[1]).toContain("From chat");
    expect(cards[2]).toContain(`${PROPOSAL_ID}:2`);
    expect(cards[3]).toContain("Second edit");
    expect(posts("chat.postMessage")).toHaveLength(0);
    expect(posts("chat.update")).toHaveLength(0);
  });

  it("drops the proposal when the card could not be shown", async () => {
    mocks.slackPost.mockResolvedValueOnce({ ok: false, error: "user_not_in_channel" } as never);
    expect(await proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek"))).toContain("user_not_in_channel");
    expect(state.proposals.get(PROPOSAL_ID)?.status).toBe("cancelled");
  });

  it.each(["natalia", "admin"])("hides the proposal from %s in the tool and the prompt", async (userId) => {
    state.proposals.set(PROPOSAL_ID, makeProposal({ channelId: "C1", messageTs: null }) as unknown as Record<string, unknown>);
    expect(await pendingProposalPrompt("C1:100.1", userId)).toBe("");
    for (const action of ["update", "confirm", "cancel", "show"]) {
      const change = action === "update" ? { title: "Hijacked" } : {};
      for (const target of [{}, { proposal_id: PROPOSAL_ID }]) {
        const result = await updateProposalTool.execute({ action, ...target, ...change }, toolCtx(userId));
        expect(result).toMatch(/no (such )?pending job proposal|Nie znaleziono tej propozycji/);
        expect(result).not.toMatch(/Weekly|Franciszek/);
      }
    }
    expect(state.proposals.get(PROPOSAL_ID)).toMatchObject({ status: "pending", revision: 0 });
    expect(mocks.slackPost).not.toHaveBeenCalled();

    const own = await pendingProposalPrompt("C1:100.1", "franek");
    expect(own).toContain("Weekly AI usage report");
    expect(own).toContain("Other people read this channel");
  });

  it.each([JOB_PROPOSAL_CONFIRM_ACTION_ID, JOB_PROPOSAL_EDIT_ACTION_ID, JOB_PROPOSAL_CANCEL_ACTION_ID])(
    "refuses a stale %s click and replaces the old card with the current one",
    async (actionId) => {
      state.proposals.set(
        PROPOSAL_ID,
        makeProposal({ channelId: "C1", messageTs: null, revision: 2 }) as unknown as Record<string, unknown>,
      );
      for (const value of [`${PROPOSAL_ID}:1`, PROPOSAL_ID]) {
        mocks.respond.mockClear();
        await handleProposalAction(click(actionId, value));
        expect(mocks.respond).toHaveBeenCalledWith(
          "https://hooks.slack.com/actions/1",
          expect.objectContaining({ replace_original: true, blocks: expect.any(Array) }),
        );
        expect(JSON.stringify(mocks.respond.mock.calls)).toContain(`${PROPOSAL_ID}:2`);
      }
      expect(state.proposals.get(PROPOSAL_ID)?.status).toBe("pending");
      expect(posts("views.open")).toHaveLength(0);
      expect(posts("chat.postMessage")).toHaveLength(0);
    },
  );

  it.each([
    ["C1", "button"],
    ["C1", "chat"],
    ["D1", "button"],
    ["D1", "chat"],
  ])("posts one public confirmation in %s after a %s confirmation", async (channelId, way) => {
    const messageTs = channelId === "D1" ? "200.1" : null;
    state.proposals.set(PROPOSAL_ID, makeProposal({ channelId, messageTs }) as unknown as Record<string, unknown>);
    const confirm = () =>
      way === "button"
        ? handleProposalAction(click(JOB_PROPOSAL_CONFIRM_ACTION_ID, `${PROPOSAL_ID}:0`, "U_FRANEK", channelId))
        : updateProposalTool.execute({ action: "confirm", proposal_id: PROPOSAL_ID }, toolCtx("franek", "slack", channelId));
    const result = await confirm();
    await confirm();
    if (way === "chat") expect(result).toContain("already posted");
    const [announcement, ...more] = posts("chat.postMessage");
    expect(more).toHaveLength(0);
    expect(announcement).toMatchObject({ channel: channelId, thread_ts: "100.1" });
    expect(announcement.text).toContain("Weekly AI usage report");
    expect(announcement.text).toContain("poniedziałki o 9:00");
    expect(announcement.text).toContain("Pierwsze uruchomienie");
    expect(announcement.text).not.toMatch(/Collect weekly|Victoria|DM due developers/);
    expect(mocks.insertRecurringReminder).toHaveBeenCalledOnce();
    if (channelId === "C1" && way === "button") expect(JSON.stringify(mocks.respond.mock.calls[0])).toContain("Utworzono");
  });

  it("writes the confirmation in English for channels in other languages, without pings", () => {
    const proposal = makeProposal({ draft: { ...recurringDraft(), title: "Report for <@UFRANEK1> <!channel>" } } as Partial<Proposal>);
    const text = proposalAnnouncement(proposal, new Date("2026-12-21T08:00:00Z"), "en", new Map([["UFRANEK1", "Franciszek"]]));
    expect(text).toContain("Recurring job set up: *Report for Franciszek @channel*");
    expect(text).toContain("First run: ");
  });

  it("keeps the job when the public confirmation fails and lets the reply confirm it", async () => {
    state.proposals.set(PROPOSAL_ID, makeProposal({ channelId: "C1", messageTs: null }) as unknown as Record<string, unknown>);
    mocks.slackPost.mockResolvedValueOnce({ ok: false, error: "restricted_action" } as never);
    const result = await updateProposalTool.execute({ action: "confirm" }, toolCtx("franek"));
    expect(result).toContain("could not be posted");
    expect(state.proposals.get(PROPOSAL_ID)?.status).toBe("created");
    expect(await confirmJobProposal(PROPOSAL_ID, "franek")).toMatchObject({ ok: false, reason: "already_decided" });
    expect(posts("chat.postMessage")).toHaveLength(1);
    expect(mocks.insertRecurringReminder).toHaveBeenCalledOnce();
  });

  it.each(["trigger", "task"])("refuses to confirm in a %s run", async (kind) => {
    state.proposals.set(PROPOSAL_ID, makeProposal() as unknown as Record<string, unknown>);
    const result = await updateProposalTool.execute({ action: "confirm", proposal_id: PROPOSAL_ID }, toolCtx("franek", kind));
    expect(result).toContain("only by a person");
    expect(state.proposals.get(PROPOSAL_ID)?.status).toBe("pending");
  });

  it("posts one card for parallel propose-job calls", async () => {
    await Promise.all([1, 2].map(() => proposeTool.execute({ kind: "recurring", ...recurringDraft() }, toolCtx("franek", "slack", "D1"))));
    expect(mocks.slackPost.mock.calls.filter(([endpoint]) => endpoint === "chat.postMessage")).toHaveLength(1);
    expect(state.proposals.size).toBe(1);
  });

  it("saves the fields typed on the card before creating the job", async () => {
    const proposal = makeProposal({ channelId: "C1", messageTs: null });
    state.proposals.set(PROPOSAL_ID, proposal as unknown as Record<string, unknown>);
    await handleProposalAction({
      ...click(JOB_PROPOSAL_CONFIRM_ACTION_ID, `${PROPOSAL_ID}:0`),
      state: { values: typed(proposal, { title: "Typed title", cron: "0 10 * * 2", max_cost_usd: "2.5" }) },
    });
    expect(state.proposals.get(PROPOSAL_ID)).toMatchObject({ status: "created", revision: 1 });
    expect(mocks.insertRecurringReminder).toHaveBeenCalledWith(
      expect.anything(),
      "franek",
      expect.objectContaining({ cron: "0 10 * * 2", maxCostUsd: "2.50" }),
    );
    expect(posts("chat.postMessage")[0].text).toContain("Typed title");
  });

  it("keeps the card and its typed text when a typed field is invalid", async () => {
    const proposal = makeProposal({ channelId: "C1", messageTs: null });
    state.proposals.set(PROPOSAL_ID, proposal as unknown as Record<string, unknown>);
    state.takenNames.add("taken_slug");
    for (const edits of [{ cron: "0 8-20 * * *" }, { name: "taken_slug" }] as Record<string, string>[]) {
      await handleProposalAction({
        ...click(JOB_PROPOSAL_CONFIRM_ACTION_ID, `${PROPOSAL_ID}:0`),
        state: { values: typed(proposal, edits) },
      });
    }
    expect(state.proposals.get(PROPOSAL_ID)).toMatchObject({ status: "pending", revision: 0 });
    expect(mocks.respond).not.toHaveBeenCalled();
    expect(mocks.insertRecurringReminder).not.toHaveBeenCalled();
    const warnings = posts("chat.postEphemeral").map((body) => String(body.text));
    expect(warnings).toEqual([expect.stringContaining("Harmonogram"), expect.stringContaining("taken_slug")]);
  });

  it("turns an old card's Edytuj click into the editable card", async () => {
    state.proposals.set(PROPOSAL_ID, makeProposal({ channelId: "C1", messageTs: null }) as unknown as Record<string, unknown>);
    await handleProposalAction(click(JOB_PROPOSAL_EDIT_ACTION_ID, `${PROPOSAL_ID}:0`));
    expect(JSON.stringify(mocks.respond.mock.calls)).toContain("job_proposal_0_title");
    expect(posts("views.open")).toHaveLength(0);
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
