import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const kaneo = vi.hoisted(() => ({ members: [] as { id: string; name: string; email: string }[] }));
vi.mock("../../lib/kaneo/client.ts", async (original) => ({
  ...(await original<object>()),
  listWorkspaces: async () => ({ ok: true, value: [{ id: "w1", name: "AV", slug: "av" }] }),
  listProjects: async () => ({
    ok: true,
    value: [
      { id: "k1", workspaceId: "w1", slug: "MAN", name: "Manfrod" },
      { id: "k2", workspaceId: "w1", slug: "SEC", name: "Secret" },
    ],
  }),
  projectMembers: async (_workspaceId: string, projectId?: string) => ({ ok: true, value: projectId === "k2" ? [] : kaneo.members }),
}));
vi.mock("../../lib/linear/installation.ts", () => ({ installationToken: async () => ({ ok: true, value: "token" }) }));
vi.mock("../../lib/linear/client.ts", async (original) => ({
  ...(await original<object>()),
  listTeams: async () => ({ ok: true, value: [{ id: "team-1", name: "AV", key: "AV" }] }),
}));

const { db, tables } = await import("../../lib/db/index.ts");
const kaneoIndex = await import("../../lib/kaneo/index.ts");
const linearIndex = await import("../../lib/linear/index.ts");

describe.runIf(process.env.TEST_DATABASE_URL)("tracker connections", () => {
  const user = { id: randomUUID(), email: "Tracker@example.com" };
  const installationId = randomUUID();
  const projectIds: string[] = [];
  let projectId: string;

  beforeEach(async () => {
    kaneo.members = [{ id: "m1", name: "T", email: "tracker@example.com" }];
    projectId = randomUUID();
    projectIds.push(projectId);
    const now = new Date();
    await db.insert(tables.projects).values({ id: projectId, slug: projectId, name: "Tracker test", insertedAt: now, updatedAt: now });
    await db
      .insert(tables.users)
      .values({ id: user.id, slackId: `U${user.id}`, slackDmChannelId: `D${user.id}`, email: user.email, insertedAt: now, updatedAt: now })
      .onConflictDoNothing();
    await db
      .insert(tables.linearInstallations)
      .values({ id: installationId, organizationId: installationId, accessToken: Buffer.from("x") })
      .onConflictDoNothing();
  });

  afterAll(async () => {
    for (const id of projectIds) {
      await db.delete(tables.projectLinearConnections).where(eq(tables.projectLinearConnections.projectId, id));
      await db.delete(tables.projects).where(eq(tables.projects.id, id));
    }
    await db.delete(tables.linearInstallations).where(eq(tables.linearInstallations.id, installationId));
    await db.delete(tables.users).where(eq(tables.users.id, user.id));
  });

  const connectKaneo = (kaneoProjectId = "k1") => kaneoIndex.connect(projectId, user, "w1", kaneoProjectId);
  const connectLinear = () => linearIndex.connect(projectId, user.id, installationId, "team-1");

  it("switches trackers only after the current one is disconnected", async () => {
    expect((await connectKaneo()).ok).toBe(true);
    expect(await connectLinear()).toEqual({ ok: false, error: "other_tracker_connected" });
    await kaneoIndex.disconnect(projectId);
    expect((await connectLinear()).ok).toBe(true);
    expect(await connectKaneo()).toEqual({ ok: false, error: "other_tracker_connected" });
    await linearIndex.disconnect(projectId);
    expect((await connectKaneo()).ok).toBe(true);
    expect(await linearIndex.getConnection(projectId)).toBeNull();
  });

  it("lets only one win when both are connected at once", async () => {
    const results = await Promise.all([connectKaneo(), connectLinear()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("offers and connects only Kaneo projects the person can access", async () => {
    const offered = await kaneoIndex.linkableProjects(user.email);
    expect(offered.ok && offered.value.map((project) => project.id)).toEqual(["k1"]);
    expect(await connectKaneo("k2")).toEqual({ ok: false, error: "no_access" });
    kaneo.members = [];
    expect(await connectKaneo()).toEqual({ ok: false, error: "no_access" });
    expect(await kaneoIndex.getConnection(projectId)).toBeNull();
  });
});
