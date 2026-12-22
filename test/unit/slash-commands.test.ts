import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(async (_method: string, _body: { text: string }) => ({ ok: true, body: {} })),
  postStatus: vi.fn(async () => {}),
  getActiveMapping: vi.fn(),
  getUserBySlackId: vi.fn(),
}));
vi.mock("../../lib/slack/api.ts", async (original) => ({ ...(await original<object>()), post: mocks.post }));
vi.mock("../../lib/linear/status.ts", () => ({ postStatus: mocks.postStatus }));
vi.mock("../../lib/memory/access.ts", () => ({ getActiveMapping: mocks.getActiveMapping }));
vi.mock("../../lib/accounts.ts", async (original) => ({ ...(await original<object>()), getUserBySlackId: mocks.getUserBySlackId }));

const { handleSlashCommand } = await import("../../lib/slack/commands.ts");

const project = { id: "p1", slug: "manfrod" };
const say = async (command: string, text = "") => {
  await handleSlashCommand({ command, text, userId: "U1", channelId: "C1", channelName: "manfrod" });
  const [method, body] = mocks.post.mock.lastCall ?? [];
  return { method, text: body?.text ?? "" };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.post.mockClear();
  mocks.getActiveMapping.mockResolvedValue({ project });
  mocks.getUserBySlackId.mockResolvedValue({ role: "admin", name: "Ann", email: "ann@example.com" });
});

describe("slash commands", () => {
  it.each([
    ["/manfrod", "connect"],
    ["/manfrod", "  Connect "],
    ["/linear-status", ""],
  ])("%s %s opens the tracker card for anyone in a project channel", async (command, text) => {
    mocks.getUserBySlackId.mockResolvedValue({ role: "user" });
    await say(command, text);
    expect(mocks.postStatus).toHaveBeenCalledWith("C1", "U1", project);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("connect explains itself outside a project channel", async () => {
    mocks.getActiveMapping.mockResolvedValue(null);
    expect(await say("/manfrod", "connect")).toMatchObject({ method: "chat.postEphemeral" });
    expect(mocks.postStatus).not.toHaveBeenCalled();
  });

  it.each(["", "help", "nonsense", "constructor"])("shows help privately for '%s', with admin commands only to admins", async (text) => {
    const forAdmin = await say("/manfrod", text);
    expect(forAdmin.method).toBe("chat.postEphemeral");
    expect(forAdmin.text).toContain("/manfrod add-user");
    mocks.getUserBySlackId.mockResolvedValue(null);
    const forOthers = await say("/manfrod", text);
    expect(forOthers.text).toContain("/manfrod connect");
    expect(forOthers.text).not.toContain("add-user");
  });

  it.each([
    ["/manfrod", "channels"],
    ["/manfrod", "map company"],
    ["/manfrod", "add-user <@U2> bob@example.com"],
    ["/status-manfrod", ""],
    ["/status-manfrod", "map company"],
    ["/add-user", "<@U2> bob@example.com"],
  ])("%s %s is refused to people who are not admins", async (command, text) => {
    mocks.getUserBySlackId.mockResolvedValue({ role: "user" });
    const answer = await say(command, text);
    expect(answer.method).toBe("chat.postEphemeral");
    expect(answer.text).toContain("Tylko admin");
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it("passes the arguments on, from the old command too", async () => {
    expect((await say("/manfrod", "add-user <@U2> bob@example.com")).text).toContain("<@U2> już jest w bazie");
    expect((await say("/add-user", "<@U2> bob@example.com")).text).toContain("<@U2> już jest w bazie");
    expect((await say("/manfrod", "map")).text).toContain("/manfrod map company");
    expect((await say("/status-manfrod", "map a b c")).text).toContain("/manfrod map company");
  });
});
