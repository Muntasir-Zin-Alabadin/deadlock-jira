/**
 * Backend entry point. Every `handler` in manifest.yml points at an export of this file:
 *
 *   resolver         -> handler        (UI Kit frontends call these through @forge/bridge `invoke`)
 *   issue-trigger-fn -> onIssueEvent   (Jira issue created / updated events)
 *   rovo-action-fn   -> onRovoAction   (Rovo agent actions)
 *   mcp-tool-fn      -> onMcpTool      (tools exposed by the rovo:mcp module)
 *
 * Whose permissions are used:
 *  - User-facing entry points (resolvers, Rovo actions, MCP tools) call Jira with `asUser()`,
 *    so Jira itself enforces what the person may see and change.
 *  - The issue trigger has no user, so it uses `asApp()`. It only writes a keys-and-tokens
 *    snapshot to app storage, and nothing in that snapshot is returned to users.
 */
import api from "@forge/api";
import Resolver from "@forge/resolver";
import {
  checkIssueCollisions,
  checkResourceCollisions,
  issueResultFromScan,
  linkIssues,
  normalizeIssueKey,
  normalizeProjectKey,
  projectKeyFromIssueKey,
  scanProject,
  syncProjectCache,
} from "./services/collisionEngine";
import { getTeamworkGraphContext } from "./services/teamworkGraph";
import type { IssueCollisionResult, LinkResult, ProjectScan } from "./types";

/** Ignore issue events if the project was already scanned this recently (event bursts are common). */
const TRIGGER_MIN_INTERVAL_MS = 15_000;

// ---------------------------------------------------------------------------
// 1. Resolver: called by the issue panel and the project page
// ---------------------------------------------------------------------------

/** The part of the resolver context we read. Forge fills this in; the browser cannot spoof it. */
interface ExtensionContext {
  extension?: {
    issue?: { key?: string };
    project?: { key?: string };
  };
}

const resolver = new Resolver();

// Issue panel: collisions for the issue currently being viewed.
resolver.define(
  "getIssueCollisions",
  async ({ context }): Promise<IssueCollisionResult> => {
    const { extension } = context as ExtensionContext;
    const issueKey = extension?.issue?.key;
    const projectKey = extension?.project?.key;
    if (!issueKey || !projectKey) {
      throw new Error("This view must be opened from a Jira issue.");
    }
    const scan = await scanProject(projectKey, api.asUser());
    const result = issueResultFromScan(issueKey, scan);
    // Involved people = this issue plus every issue it collides with.
    const involvedKeys = new Set([result.issueKey]);
    for (const collision of result.collisions) {
      involvedKeys.add(collision.sourceKey);
      involvedKeys.add(collision.targetKey);
    }
    result.teamworkGraph = await getTeamworkGraphContext(
      scan.issues.filter((issue) => involvedKeys.has(issue.key)),
      api.asUser(),
    );
    return result;
  },
);

// Project page: every unlinked collision in the current project.
resolver.define(
  "getProjectDeadlocks",
  async ({ context }): Promise<ProjectScan> => {
    const { extension } = context as ExtensionContext;
    const projectKey = extension?.project?.key;
    if (!projectKey) {
      throw new Error("This view must be opened from a Jira project.");
    }
    const scan = await scanProject(projectKey, api.asUser());
    // Involved people = anyone assigned to an issue that is part of a collision.
    const involvedKeys = new Set(
      scan.collisions.flatMap((collision) => [
        collision.sourceKey,
        collision.targetKey,
      ]),
    );
    scan.teamworkGraph = await getTeamworkGraphContext(
      scan.issues.filter((issue) => involvedKeys.has(issue.key)),
      api.asUser(),
    );
    return scan;
  },
);

// Both views: create a "Relates" link between two colliding issues.
resolver.define(
  "linkCollidingIssues",
  async ({ payload }): Promise<LinkResult> => {
    const { sourceKey, targetKey } = (payload ?? {}) as {
      sourceKey?: string;
      targetKey?: string;
    };
    if (!sourceKey || !targetKey) {
      throw new Error("Both sourceKey and targetKey are required.");
    }
    return linkIssues(sourceKey, targetKey, api.asUser());
  },
);

export const handler = resolver.getDefinitions();

// ---------------------------------------------------------------------------
// 2. Issue trigger: keep the cached snapshot up to date
// ---------------------------------------------------------------------------

/** The part of the Jira issue event payload we read. */
interface IssueEvent {
  issue?: {
    key?: string;
    fields?: { project?: { key?: string } };
  };
}

export async function onIssueEvent(event: IssueEvent): Promise<void> {
  // Prefer the project key from the event; fall back to the issue key prefix ("ABC-1" -> "ABC").
  const projectKey =
    event.issue?.fields?.project?.key ??
    (event.issue?.key ? projectKeyFromIssueKey(event.issue.key) : undefined);

  if (!projectKey) {
    console.warn("Deadlock: issue event without a project key, skipping.");
    return;
  }

  try {
    const scan = await syncProjectCache(
      projectKey,
      api.asApp(),
      TRIGGER_MIN_INTERVAL_MS,
    );
    console.log(
      scan
        ? `Deadlock: cached ${projectKey}: ${scan.collisions.length} unlinked collisions.`
        : `Deadlock: ${projectKey} was scanned recently, skipping.`,
    );
  } catch (error) {
    // Do not rethrow: a failed cache refresh must never break issue creation or editing.
    console.error(`Deadlock: failed to refresh cache for ${projectKey}`, error);
  }
}

// ---------------------------------------------------------------------------
// 3. Rovo agent actions and MCP tools
// ---------------------------------------------------------------------------

/**
 * Payload passed to Rovo actions and MCP tools: the action inputs, plus an optional
 * `context` object that Atlassian fills in (for example the Jira issue being viewed).
 */
interface ActionPayload {
  issueKey?: string;
  sourceKey?: string;
  targetKey?: string;
  projectKey?: string;
  query?: string;
  context?: {
    moduleKey?: string;
    jira?: { issueKey?: string | number; projectKey?: string };
  };
}

/** Result returned to the agent. It reads this JSON and explains it in natural language. */
type ToolResult = Record<string, unknown>;

/** Turns any thrown value into a short message the agent can relay. */
function failure(error: unknown): ToolResult {
  return {
    success: false,
    error: error instanceof Error ? error.message : "Unexpected error.",
  };
}

/**
 * Picks which action was called. The module key is the reliable signal; if Atlassian does
 * not provide it, we infer the action from which inputs are present.
 */
function isAction(
  payload: ActionPayload,
  key: string,
  fallback: boolean,
): boolean {
  const moduleKey = payload.context?.moduleKey;
  return moduleKey ? moduleKey === key : fallback;
}

export async function onRovoAction(
  payload: ActionPayload,
): Promise<ToolResult> {
  try {
    if (
      isAction(
        payload,
        "link-colliding-issues",
        Boolean(payload.sourceKey && payload.targetKey),
      )
    ) {
      if (!payload.sourceKey || !payload.targetKey) {
        return {
          success: false,
          error: "Both sourceKey and targetKey are required.",
        };
      }
      return {
        ...(await linkIssues(
          payload.sourceKey,
          payload.targetKey,
          api.asUser(),
        )),
      };
    }

    // Default action: scan-issue-collisions. Input is LLM-produced, so fall back to the
    // trusted page context when the input is missing or malformed.
    const issueKey = pickIssueKey(
      payload.issueKey,
      payload.context?.jira?.issueKey,
    );
    const result = await checkIssueCollisions(
      issueKey,
      projectKeyFromIssueKey(issueKey),
      api.asUser(),
    );
    return { success: true, ...result };
  } catch (error) {
    return failure(error);
  }
}

/** Returns the first candidate that is a valid issue key. */
function pickIssueKey(
  ...candidates: Array<string | number | undefined>
): string {
  for (const candidate of candidates) {
    try {
      return normalizeIssueKey(String(candidate ?? ""));
    } catch {
      // Not a valid key; try the next candidate.
    }
  }
  throw new Error("A valid issue key (for example ABC-123) is required.");
}

export async function onMcpTool(payload: ActionPayload): Promise<ToolResult> {
  try {
    if (
      isAction(
        payload,
        "check_resource_collisions",
        payload.query !== undefined,
      )
    ) {
      if (!payload.projectKey || payload.query === undefined) {
        return {
          success: false,
          error: "Both projectKey and query are required.",
        };
      }
      const result = await checkResourceCollisions(
        payload.projectKey,
        payload.query,
        api.asUser(),
      );
      return { success: true, ...result };
    }

    // Default tool: get_project_deadlocks.
    if (!payload.projectKey) {
      return { success: false, error: "projectKey is required." };
    }
    const scan = await scanProject(
      normalizeProjectKey(payload.projectKey),
      api.asUser(),
    );
    return {
      success: true,
      projectKey: scan.projectKey,
      activeIssueCount: scan.activeIssueCount,
      truncated: scan.truncated,
      linkedOverlapCount: scan.linkedOverlapCount,
      deadlocks: scan.collisions,
    };
  } catch (error) {
    return failure(error);
  }
}
