import { getUser } from "../../lib/accounts.ts";
import { getConnection } from "../../lib/linear/index.ts";
import type { Requester } from "../../lib/linear/calls.ts";
import { trackerProjectForPerson } from "./tracker-access.ts";

export const linearProjectForPerson = (channel: string, userId: string | null | undefined) =>
  trackerProjectForPerson("Linear", async (projectId) => Boolean(await getConnection(projectId)), channel, userId);

export async function linearRequester(userId: string | null | undefined): Promise<Requester | null> {
  const user = userId ? await getUser(userId) : null;
  return user ? { name: user.name, email: user.email, image: user.image } : null;
}
