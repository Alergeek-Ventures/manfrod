import { describe, expect, it } from "vitest";
import { commentFor, readable, withoutSecrets } from "../../lib/kaneo/text.ts";

const ann = { id: "u1", name: 'Ann "A" <b>' };
const MENTION = '<kaneo-mention id="u1" label="Ann &quot;A&quot; &lt;b&gt;"></kaneo-mention>';

describe("comments written to Kaneo", () => {
  it("mention the person who asked, with the name escaped", () => {
    expect(commentFor(ann, "Done.")).toBe(`${MENTION} Done.`);
    expect(commentFor(ann, "- one\n- two")).toBe(`${MENTION}\n\n- one\n- two`);
    expect(commentFor(null, "Done.")).toBe("Done.");
  });

  it("drop mentions of other people, images and Slack link syntax", () => {
    const reply =
      'See <https://a.test/x|the doc> ![pic](https://evil.test/?q=1) <img src="x"> <kaneo-mention id="u2" label="Bob"></kaneo-mention>';
    expect(commentFor(null, reply)).toBe("See [the doc](https://a.test/x) [pic](https://evil.test/?q=1)  @Bob");
  });

  it("stay within Kaneo's length limit", () => {
    const comment = commentFor(ann, "x".repeat(20_000));
    expect(comment).toHaveLength(10_000);
    expect(comment.endsWith("…")).toBe(true);
  });
});

describe("comments read from Kaneo", () => {
  it("show mentions as names and withhold secrets", () => {
    expect(readable('<kaneo-mention id="u2" label="Bob"></kaneo-mention> look')).toBe("@Bob look");
    expect(withoutSecrets(`token ghp_${"a1B2c3D4e5F6".repeat(3)}`)).toBe("[withheld - looks like a secret]");
  });
});
