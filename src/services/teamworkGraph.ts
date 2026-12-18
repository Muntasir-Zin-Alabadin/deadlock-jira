/**
 * Teamwork Graph context.
 *
 * Teamwork Graph is Atlassian's data graph of people, work items and projects. We use it to
 * answer one question for the people involved in a collision: "what other work is this person
 * connected to?" That tells us whether a collision crosses people (and so likely teams).
 *
 * Everything here is best effort. A new test site often has an empty or not-yet-indexed
 * graph, and a scope the admin did not grant returns an empty result instead of an error.
 * So every failure path falls back to a plain result built from our own scan, and this file
 * never throws.
 *
 * Calls go through `@forge/api` (`requestTeamworkGraph`), which talks to Atlassian's own
 * gateway. No external network access is involved. Graph calls only work `asUser()`.
 */
import type { TeamworkGraphFetchMethods } from '@forge/api';
import type { ScannedIssue, TeamworkGraphContext } from '../types';

/** Anything that can call Teamwork Graph. `api.asUser()` satisfies this. */
export type TeamworkGraphClient = Pick<TeamworkGraphFetchMethods, 'requestTeamworkGraph'>;

/** Limit graph lookups per request. Each assignee is one call. */
const MAX_ASSIGNEES = 10;

/** Header Atlassian documents for the experimental Teamwork Graph gateway. */
const GRAPH_HEADERS = { 'X-ExperimentalApi': 'TeamworkGraph' };

/**
 * Curated query: Jira work items assigned to one user. Curated queries are the supported way
 * to read the graph (raw Cypher is refused). Needs these manifest scopes:
 *   read:graph:issue:jira  (returns JiraWorkItem)
 *   read:graph:user:atlassian  (starts from AtlassianUser)
 *   read:graph:project:jira  (project/space context of the work items)
 * `first` is capped at 25 by the API.
 */
const ASSIGNED_WORK_QUERY = `
  query deadlock_assignedWork($userId: ID!) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25) {
      edges {
        node {
          ... on JiraWorkItem {
            id
            title
          }
        }
      }
    }
  }
`;

/** Shape of the part of the GraphQL response we read. */
interface AssignedWorkResponse {
  data?: {
    atlassianUserAssignedJiraWorkItems?: {
      edges?: Array<{ node?: { id?: string } | null }>;
    } | null;
  } | null;
  errors?: unknown[];
}

/** Converts a Jira account id to the ARI the graph expects. */
function userAri(accountId: string): string {
  return `ari:cloud:identity::user/${accountId}`;
}

/**
 * Number of work items the graph connects to one assignee, or 0 when the graph has nothing,
 * returns errors, or the call fails for any reason.
 */
async function countConnectedWorkItems(
  accountId: string,
  client: TeamworkGraphClient,
): Promise<number> {
  try {
    const response = await client.requestTeamworkGraph(
      ASSIGNED_WORK_QUERY,
      { userId: userAri(accountId) },
      'deadlock_assignedWork',
      undefined,
      GRAPH_HEADERS,
    );
    if (!response.ok) {
      return 0;
    }
    const body = (await response.json()) as AssignedWorkResponse;
    if (body.errors?.length) {
      return 0;
    }
    const edges = body.data?.atlassianUserAssignedJiraWorkItems?.edges ?? [];
    return edges.filter((edge) => Boolean(edge.node?.id)).length;
  } catch (error) {
    // Network or runtime failure: log for debugging and treat as "no graph data".
    console.warn('Deadlock: Teamwork Graph lookup failed, using fallback.', error);
    return 0;
  }
}

/**
 * Builds the Teamwork Graph context for the issues involved in collisions.
 * Always resolves; on any problem it returns a `fallback` context built from the scan alone.
 *
 * @param involvedIssues the issues that take part in at least one collision
 */
export async function getTeamworkGraphContext(
  involvedIssues: ScannedIssue[],
  client: TeamworkGraphClient,
): Promise<TeamworkGraphContext> {
  // Distinct assignees, by account id. Unassigned issues are ignored.
  const accountIds = [
    ...new Set(
      involvedIssues
        .map((issue) => issue.assigneeAccountId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const assigneeCount = accountIds.length;
  const crossAssignee = assigneeCount > 1;

  if (assigneeCount === 0) {
    return {
      source: 'fallback',
      crossAssignee: false,
      assigneeCount: 0,
      graphAssigneeCount: 0,
      graphWorkItemCount: 0,
      summary: 'No assignees on the colliding issues, so there is no graph context to show.',
    };
  }

  try {
    const counts = await Promise.all(
      accountIds.slice(0, MAX_ASSIGNEES).map((id) => countConnectedWorkItems(id, client)),
    );
    const graphAssigneeCount = counts.filter((count) => count > 0).length;
    const graphWorkItemCount = counts.reduce((sum, count) => sum + count, 0);
    const people = `${assigneeCount} assignee${assigneeCount === 1 ? '' : 's'}`;
    const spread = crossAssignee ? 'Collisions span multiple assignees.' : 'Collisions involve one assignee.';

    if (graphWorkItemCount > 0) {
      return {
        source: 'teamwork-graph',
        crossAssignee,
        assigneeCount,
        graphAssigneeCount,
        graphWorkItemCount,
        summary: `${spread} Teamwork Graph connects ${graphAssigneeCount} of ${people} to ${graphWorkItemCount} work items.`,
      };
    }

    return {
      source: 'fallback',
      crossAssignee,
      assigneeCount,
      graphAssigneeCount: 0,
      graphWorkItemCount: 0,
      summary: `${spread} Teamwork Graph returned no data (site not indexed yet, or scopes not granted), so this is based on the scan only.`,
    };
  } catch (error) {
    console.warn('Deadlock: Teamwork Graph context failed, using fallback.', error);
    return {
      source: 'fallback',
      crossAssignee,
      assigneeCount,
      graphAssigneeCount: 0,
      graphWorkItemCount: 0,
      summary: 'Teamwork Graph is unavailable, so this is based on the scan only.',
    };
  }
}
