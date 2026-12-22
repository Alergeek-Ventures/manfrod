import { recentTasks } from "../kaneo/activity.ts";
import { getConnection as getKaneoConnection, taskUrlBase } from "../kaneo/index.ts";
import { teamActivity } from "../linear/calls.ts";
import type { ActivityIssue } from "../linear/client.ts";

export interface TrackerActivity {
  tracker: "Linear" | "Kaneo";
  key: string;
  issueUrlBase: string;
  issues: ActivityIssue[];
}

export async function trackerActivity(projectId: string, since: Date): Promise<TrackerActivity | null> {
  const kaneo = await getKaneoConnection(projectId);
  if (kaneo) {
    const issues = await recentTasks(kaneo, since);
    return issues && { tracker: "Kaneo", key: kaneo.kaneoProjectSlug, issueUrlBase: taskUrlBase(kaneo), issues };
  }
  const linear = await teamActivity(projectId, since);
  return linear && { tracker: "Linear", key: linear.key, issueUrlBase: `https://linear.app/${linear.urlKey}/issue`, issues: linear.issues };
}
