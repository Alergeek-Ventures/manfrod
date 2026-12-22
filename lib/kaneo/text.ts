import { containsSecret } from "../security/secrets.ts";

const MENTION = /<kaneo-mention\b[^>]*?\blabel="([^"]*)"[^>]*>(?:\s*<\/kaneo-mention>)?/gi;
const LEFTOVER_MENTION = /<\/?kaneo-mention\b[^>]*>/gi;
const SLACK_LINK = /<(https?:\/\/[^|>\s]+)\|([^>\n]+)>/g;
const STARTS_A_BLOCK = /^([-*+#>|`]|\d+[.)])/;
const MAX_COMMENT_CHARS = 10_000;

const withoutMentions = (content: string) => content.replace(MENTION, "@$1").replace(LEFTOVER_MENTION, "");

export const withoutSecrets = (content: string) => (containsSecret(content) ? "[withheld - looks like a secret]" : content.trim());

export const readable = (content: string) => withoutSecrets(withoutMentions(content));

const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const mention = (person: { id: string; name: string }) =>
  `<kaneo-mention id="${attribute(person.id)}" label="${attribute(person.name)}"></kaneo-mention>`;

export function commentFor(person: { id: string; name: string } | null, reply: string): string {
  const text = withoutMentions(reply)
    .replace(SLACK_LINK, "[$2]($1)")
    .replaceAll("![", "[")
    .replace(/<img\b[^>]*>/gi, "")
    .trim();
  const prefix = person ? `${mention(person)}${STARTS_A_BLOCK.test(text) ? "\n\n" : " "}` : "";
  const room = MAX_COMMENT_CHARS - prefix.length;
  return `${prefix}${text.length > room ? `${text.slice(0, room - 1)}…` : text}`;
}
