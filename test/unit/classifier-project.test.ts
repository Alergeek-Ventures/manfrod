import { describe, expect, it } from "vitest";
import { noteProjectId, projectContext, replyContext } from "../../lib/memory/classifier.ts";

const projects = [
  { id: "p-manfrod", slug: "manfrod", name: "Manfrod" },
  { id: "p-firmowid", slug: "firmowid", name: "Firmowid" },
];

describe("noteProjectId", () => {
  it("keeps the channel's project unless the classifier names another one", () => {
    expect(noteProjectId(projects, "p-manfrod", { action: "create_memory" })).toBe("p-manfrod");
    expect(noteProjectId(projects, "p-manfrod", { project: "manfrod" })).toBe("p-manfrod");
    expect(noteProjectId(projects, "p-manfrod", { project: "Firmowid" })).toBe("p-firmowid");
    expect(noteProjectId(projects, "p-manfrod", { project: null })).toBeNull();
    expect(noteProjectId(projects, "p-manfrod", { project: "kalafiornia" })).toBeNull();
    expect(noteProjectId(projects, null, { project: "firmowid" })).toBeNull();
  });

  it("describes the channel's project only when there is one", () => {
    expect(projectContext(projects, "p-manfrod")).toBe(
      'This channel belongs to project "manfrod" (Manfrod). Other projects: "firmowid" (Firmowid).\n',
    );
    expect(projectContext(projects, null)).toBe("");
  });
});

describe("replyContext", () => {
  it("shows Manfrod's last message so a short reply can be read with it", () => {
    expect(replyContext("Codex i Claude, czy tylko jedno?")).toBe(
      'Manfrod\'s latest message before this one, for context (the message may answer it or be about something else): "Codex i Claude, czy tylko jedno?"\n',
    );
    expect(replyContext(undefined)).toBe("");
  });

  it("clips long messages", () => {
    const line = replyContext("a".repeat(1000));
    expect(line).toContain(`"${"a".repeat(600)}…"`);
  });
});
