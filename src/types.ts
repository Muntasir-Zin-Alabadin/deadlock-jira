/**
 * Types shared by the backend (resolvers, engine) and the UI Kit frontends.
 * Frontends only ever use `import type` from this file, so no backend code
 * is pulled into the frontend bundle.
 */

/** A single active issue that was scanned, with the technical tokens found in it. */
export interface ScannedIssue {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  /** Jira account id of the assignee, used to look the person up in Teamwork Graph. */
  assigneeAccountId: string | null;
  /** Normalized technical tokens, e.g. "route:/api/users" or "file:src/db.ts". */
  tokens: string[];
}

/**
 * Cross-team context for the people involved in collisions.
 * `source` says where the numbers came from: Atlassian's Teamwork Graph, or our own
 * scan when the graph had nothing (new site, not indexed yet, scope not granted).
 */
export interface TeamworkGraphContext {
  source: "teamwork-graph" | "fallback";
  /** True when the colliding issues have more than one distinct assignee. */
  crossAssignee: boolean;
  /** Distinct assignees across the colliding issues. */
  assigneeCount: number;
  /** How many of those assignees returned work from Teamwork Graph. */
  graphAssigneeCount: number;
  /** Total work items Teamwork Graph connected to those assignees. */
  graphWorkItemCount: number;
  /** One-line, human readable explanation shown in the UI. */
  summary: string;
}

/** Two active issues that share tokens and are NOT linked in Jira. */
export interface Collision {
  sourceKey: string;
  targetKey: string;
  sourceSummary: string;
  targetSummary: string;
  /** The exact tokens both issues share. */
  sharedTokens: string[];
}

/** Result of scanning every active issue in a project. */
export interface ProjectScan {
  projectKey: string;
  scannedAt: string;
  activeIssueCount: number;
  /** True when the project had more active issues than we are willing to scan. */
  truncated: boolean;
  issues: ScannedIssue[];
  /** Unlinked collisions ("verified deadlocks"). */
  collisions: Collision[];
  /** Number of overlapping issue pairs that already have an issue link. */
  linkedOverlapCount: number;
  /** Added by the resolver for the UI; absent for MCP and cache use. */
  teamworkGraph?: TeamworkGraphContext;
}

/** Response of the `getIssueCollisions` resolver (issue panel). */
export interface IssueCollisionResult {
  issueKey: string;
  projectKey: string;
  /** False when the issue is Done (or otherwise not part of the active scan). */
  isActive: boolean;
  tokens: string[];
  collisions: Collision[];
  scannedAt: string;
  teamworkGraph?: TeamworkGraphContext;
}

/** Response of the `linkCollidingIssues` resolver. */
export interface LinkResult {
  success: boolean;
  message: string;
}

/** Lightweight snapshot stored in Forge storage (no issue summaries). */
export interface CachedSnapshot {
  projectKey: string;
  scannedAt: string;
  activeIssueCount: number;
  linkedOverlapCount: number;
  collisions: Array<{
    sourceKey: string;
    targetKey: string;
    sharedTokens: string[];
  }>;
}
