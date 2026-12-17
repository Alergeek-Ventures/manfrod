import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const mocks = vi.hoisted(() => ({
  post: vi.fn(async (_endpoint: string, _body: Record<string, unknown>) => ({ ok: true as const, body: { ts: "200.1" } })),
}));

vi.mock("../../lib/slack/api.ts", async (original) => ({ ...(await original<object>()), post: mocks.post }));
vi.mock("../../lib/inngest/client.ts", async (original) => ({ ...(await original<object>()), sendEvent: vi.fn(async () => true) }));

const { db, tables } = await import("../../lib/db/index.ts");
const { and, eq, inArray, sql } = await import("drizzle-orm");
const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { confirmJobProposal, ownPendingProposal, proposeJob, updateJobProposal } = await import("../../lib/tasks/job-proposals.ts");
const { closeTask, getTask, insertTask, scheduleMissingChecks } = await import("../../lib/tasks/index.ts");

const { agentTasks, jobProposals, jobs, users } = tables;
const pendingInThread = () =>
  db
    .select()
    .from(jobProposals)
    .where(and(eq(jobProposals.channelId, CHANNEL), eq(jobProposals.threadTs, threadTs), eq(jobProposals.status, "pending")));
const userIds: string[] = [];
const CHANNEL = `D${randomUUID().slice(0, 8).toUpperCase()}`;
let threadTs = "";
let sequence = 100;

async function person() {
  const user = await findOrCreateBySlackId(`UP${randomUUID().slice(0, 8).toUpperCase()}`, `DP${randomUUID().slice(0, 8).toUpperCase()}`);
  userIds.push(user.id);
  return user.id;
}

const draft = (title: string) => ({
  title,
  goal: "Goal",
  success_criteria: "Done",
  instructions: "Do it",
  budget_summary: "Few checks",
  check_every_minutes: 60,
});

const propose = (ownerUserId: string, title: string) =>
  proposeJob({ ownerUserId, channelId: CHANNEL, threadTs, kind: "task", draft: draft(title) });

const jobsOf = (taskId: string) =>
  db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, "task_check"), sql`${jobs.args}->>'task_id' = ${taskId}`));

describe.skipIf(!enabled)("job proposals in the database", () => {
  beforeEach(() => {
    threadTs = `${(sequence += 1)}.1`;
    mocks.post.mockClear();
  });

  afterAll(async () => {
    if (userIds.length === 0) return;
    const tasks = await db.select({ id: agentTasks.id }).from(agentTasks).where(inArray(agentTasks.ownerUserId, userIds));
    for (const { id } of tasks) await db.delete(jobs).where(sql`${jobs.args}->>'task_id' = ${id}`);
    await db.delete(agentTasks).where(inArray(agentTasks.ownerUserId, userIds));
    await db.delete(jobProposals).where(inArray(jobProposals.ownerUserId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
  });

  it("keeps two owners' proposals in one thread apart", async () => {
    const [first, second] = [await person(), await person()];
    await propose(first, "First");
    await propose(second, "Second");
    expect((await ownPendingProposal(first, CHANNEL, threadTs))?.draft.title).toBe("First");
    expect((await ownPendingProposal(second, CHANNEL, threadTs))?.draft.title).toBe("Second");
    expect(await pendingInThread()).toHaveLength(2);
    const admin = await person();
    await db.update(users).set({ role: "admin" }).where(eq(users.id, admin));
    expect(await ownPendingProposal(admin, CHANNEL, threadTs)).toBeNull();
    const id = (await ownPendingProposal(first, CHANNEL, threadTs))!.id;
    for (const other of [second, admin]) expect(await confirmJobProposal(id, other)).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("posts one card when the same person proposes twice in parallel", async () => {
    const owner = await person();
    const results = await Promise.all([propose(owner, "A"), propose(owner, "B")]);
    expect(results.some((result) => result.ok)).toBe(true);
    expect(await pendingInThread()).toHaveLength(1);
    expect(mocks.post.mock.calls.filter(([endpoint]) => endpoint === "chat.postMessage")).toHaveLength(1);
  });

  it("keeps both of two concurrent edits and counts them", async () => {
    const owner = await person();
    const proposed = await propose(owner, "Title");
    if (!proposed.ok) throw new Error("not proposed");
    const results = await Promise.all([
      updateJobProposal(proposed.proposal.id, owner, { title: "Edited title" }),
      updateJobProposal(proposed.proposal.id, owner, { goal: "Edited goal" }),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await ownPendingProposal(owner, CHANNEL, threadTs)).toMatchObject({
      revision: 2,
      draft: { title: "Edited title", goal: "Edited goal" },
    });
  });

  it("creates one task for two parallel confirmations and lets the person propose again", async () => {
    const owner = await person();
    const proposed = await propose(owner, "Once");
    if (!proposed.ok) throw new Error("not proposed");
    const results = await Promise.all([confirmJobProposal(proposed.proposal.id, owner), confirmJobProposal(proposed.proposal.id, owner)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await db.select().from(agentTasks).where(eq(agentTasks.ownerUserId, owner))).toHaveLength(1);
    expect(await propose(owner, "Next")).toMatchObject({ ok: true, replaced: false });
  });

  it("schedules the first check of a task left without one, once", async () => {
    const task = await insertTask(db, {
      ownerUserId: await person(),
      title: "Unscheduled",
      goal: "g",
      successCriteria: "s",
      plan: null,
      channelId: CHANNEL,
      threadTs,
      readableLevels: ["internal"],
      writeAccess: ["internal"],
      checkEveryMinutes: 60,
      firstCheckAt: null,
      deadline: null,
    });
    await scheduleMissingChecks();
    expect(await jobsOf(task.id)).toHaveLength(0);

    const later = new Date(Date.now() + 6 * 60_000);
    await scheduleMissingChecks(later);
    const [job] = await jobsOf(task.id);
    expect(await getTask(task.id)).toMatchObject({ jobId: job.id, nextCheckAt: task.nextCheckAt });

    await db.update(agentTasks).set({ jobId: null }).where(eq(agentTasks.id, task.id));
    await scheduleMissingChecks(new Date(Date.now() + 12 * 60_000));
    expect(await jobsOf(task.id)).toHaveLength(1);
    await closeTask(task, "cancelled", "test");
  });
});
