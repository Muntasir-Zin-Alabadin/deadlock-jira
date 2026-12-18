/**
 * Deterministic collision engine.
 *
 * Idea: two active issues "collide" when they mention the same concrete technical
 * identifier (an API route, a file path, an UPPER_SNAKE_CASE schema/env name or a
 * Jira component) but nobody has linked them in Jira. There is no AI or fuzzy
 * matching here: the same input always gives the same output.
 *
 * Everything runs inside Forge. The only network calls are Jira REST calls made
 * through @forge/api, so the app has no external egress.
 */
import { route } from "@forge/api";
import type { RequestProductMethod } from "@forge/api";
import { kvs } from "@forge/kvs";
import type {
  CachedSnapshot,
  Collision,
  IssueCollisionResult,
  LinkResult,
  ProjectScan,
  ScannedIssue,
} from "../types";

// ---------------------------------------------------------------------------
// Types and constants
// ---------------------------------------------------------------------------

/**
 * Anything that can call Jira. Both `api.asUser()` and `api.asApp()` satisfy this,
 * so callers decide whose permissions are used.
 */
export interface JiraClient {
  requestJira: RequestProductMethod;
}

/** The subset of the Jira issue JSON that we ask for and read. */
interface JiraIssue {
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    comment?: { comments?: Array<{ body?: unknown }> };
    components?: Array<{ name?: string }>;
    issuelinks?: Array<{
      inwardIssue?: { key: string };
      outwardIssue?: { key: string };
    }>;
    status?: { name?: string };
    assignee?: { displayName?: string; accountId?: string } | null;
  };
}

interface SearchResponse {
  issues?: JiraIssue[];
  nextPageToken?: string;
}

/** Fields requested from the Jira search API. Keeping this list small keeps responses fast. */
const SEARCH_FIELDS = [
  "summary",
  "description",
  "comment",
  "components",
  "issuelinks",
  "status",
  "assignee",
];

/** Jira search returns at most 100 issues per page. */
const PAGE_SIZE = 100;
/** Safety cap so one huge project cannot exhaust the function's time budget. */
const MAX_ISSUES = 500;
/** Jira project keys: uppercase letters, digits and underscores, starting with a letter. */
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/;
/** Jira issue keys look like PROJ-123. */
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
/** Maximum collisions persisted in the cache, to stay far below storage value limits. */
const MAX_CACHED_COLLISIONS = 500;

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

/**
 * Validates and normalizes a project key. The key is placed inside a JQL string,
 * so strict validation is what prevents JQL injection (important because MCP and
 * Rovo inputs are produced by an LLM).
 */
export function normalizeProjectKey(projectKey: string): string {
  const normalized = String(projectKey ?? "")
    .trim()
    .toUpperCase();
  if (!PROJECT_KEY_PATTERN.test(normalized)) {
    throw new Error(`Invalid project key: "${projectKey}"`);
  }
  return normalized;
}

/** Validates and normalizes an issue key such as "abc-12" -> "ABC-12". */
export function normalizeIssueKey(issueKey: string): string {
  const normalized = String(issueKey ?? "")
    .trim()
    .toUpperCase();
  if (!ISSUE_KEY_PATTERN.test(normalized)) {
    throw new Error(`Invalid issue key: "${issueKey}"`);
  }
  return normalized;
}

/** "ABC-123" -> "ABC". */
export function projectKeyFromIssueKey(issueKey: string): string {
  const normalized = normalizeIssueKey(issueKey);
  return normalized.slice(0, normalized.lastIndexOf("-"));
}

// ---------------------------------------------------------------------------
// Text extraction (ADF)
// ---------------------------------------------------------------------------

/** Minimal shape of an Atlassian Document Format node. */
interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

/** Block-level ADF nodes. We add a line break after them so words from different blocks never merge. */
const ADF_BLOCK_TYPES = new Set([
  "doc",
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "bulletList",
  "orderedList",
  "listItem",
  "panel",
  "rule",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell",
  "expand",
  "nestedExpand",
  "mediaSingle",
  "mediaGroup",
]);

/**
 * Recursively converts an ADF document into plain text.
 * Also tolerates plain strings and null/undefined (older or empty fields).
 */
export function adfToPlainText(node: unknown): string {
  if (typeof node === "string") {
    return node;
  }
  if (node === null || typeof node !== "object") {
    return "";
  }

  const adf = node as AdfNode;

  // Leaf nodes first.
  if (adf.type === "text") {
    return adf.text ?? "";
  }
  if (adf.type === "hardBreak") {
    return "\n";
  }
  if (adf.type === "mention") {
    return String(adf.attrs?.text ?? "");
  }

  // Container nodes: concatenate children, then add a break for block nodes.
  const inner = (adf.content ?? []).map(adfToPlainText).join("");
  return adf.type && ADF_BLOCK_TYPES.has(adf.type) ? `${inner}\n` : inner;
}

/** Collects summary, description, comments and component names of an issue as one text blob + component list. */
function collectIssueText(issue: JiraIssue): {
  text: string;
  components: string[];
} {
  const fields = issue.fields ?? {};
  const parts: string[] = [
    fields.summary ?? "",
    adfToPlainText(fields.description),
  ];

  for (const comment of fields.comment?.comments ?? []) {
    parts.push(adfToPlainText(comment.body));
  }

  const components = (fields.components ?? [])
    .map((component) => component.name?.trim() ?? "")
    .filter((name) => name.length > 0);

  return { text: parts.join("\n"), components };
}

// ---------------------------------------------------------------------------
// Token extraction
// ---------------------------------------------------------------------------

/** Method + path, e.g. "POST /orders/{id}/cancel". Captures only the path. */
const METHOD_ROUTE_REGEX =
  /\b(?:GET|POST|PUT|PATCH|DELETE)\s+(\/[a-zA-Z0-9_./:-]*[a-zA-Z0-9_])/g;

/** Bare versioned or API paths such as /api/users or /v2/orders. */
const BARE_ROUTE_REGEX =
  /(?<![a-zA-Z0-9_./:-])\/(?:api|v\d+)\/[a-zA-Z0-9_./:-]*[a-zA-Z0-9_]/g;

/** File or module paths such as src/db/schema.prisma or index.ts. */
const FILE_PATH_REGEX =
  /(?<![a-zA-Z0-9_./-])[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|java|prisma|sql|yml|yaml|json|graphql)(?![a-zA-Z0-9_])/g;

/**
 * UPPER_SNAKE_CASE identifiers such as ORDERS_TABLE or DATABASE_URL.
 * We require at least one underscore: plain upper-case words (BLOCKER, ASAP) are
 * usually prose, not identifiers. The lookarounds skip Jira keys such as PROJ-12.
 */
const UPPER_SNAKE_REGEX =
  /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])(?!-\d)/g;

/** Upper-case tokens that carry no meaning for collisions. */
const NOISE_IDENTIFIERS = new Set([
  "TODO",
  "NOTE",
  "HTTP",
  "HTTPS",
  "JSON",
  "API",
  "REST",
  "FIXME",
  "HTML",
  "XML",
  "YAML",
  "NULL",
  "TRUE",
  "FALSE",
]);

/** Files that nearly every repository has. Sharing them says nothing about a collision. */
const NOISE_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "manifest.yml",
]);

/** Normalizes a route so that "/API/Users/" and "/api/users" compare equal. */
function normalizeRoute(value: string): string {
  const lower = value.toLowerCase();
  return lower.length > 1 ? lower.replace(/\/+$/, "") : lower;
}

/** Normalizes a file path: lower-case, no leading "./" or "/". */
function normalizeFile(value: string): string {
  return value.toLowerCase().replace(/^(\.\/|\/)+/, "");
}

/**
 * Extracts normalized technical tokens from free text.
 * The result is de-duplicated and sorted so output is deterministic.
 * Token format: "route:<path>", "file:<path>", "ident:<NAME>".
 */
export function extractTokens(text: string): string[] {
  // URLs would otherwise produce bogus file/route matches (e.g. https://x.com/a.json).
  const cleaned = text.replace(/https?:\/\/\S+/gi, " ");
  const tokens = new Set<string>();

  for (const match of cleaned.matchAll(METHOD_ROUTE_REGEX)) {
    tokens.add(`route:${normalizeRoute(match[1])}`);
  }
  for (const match of cleaned.matchAll(BARE_ROUTE_REGEX)) {
    tokens.add(`route:${normalizeRoute(match[0])}`);
  }
  for (const match of cleaned.matchAll(FILE_PATH_REGEX)) {
    const file = normalizeFile(match[0]);
    // Ignore noise, and anything that has no characters left besides the extension.
    if (!NOISE_FILES.has(file) && /[a-z0-9]/.test(file.split(".")[0] ?? "")) {
      tokens.add(`file:${file}`);
    }
  }
  for (const match of cleaned.matchAll(UPPER_SNAKE_REGEX)) {
    const identifier = match[0];
    if (identifier.length >= 4 && !NOISE_IDENTIFIERS.has(identifier)) {
      tokens.add(`ident:${identifier}`);
    }
  }

  return [...tokens].sort();
}

/** Extracts every token of one Jira issue: text tokens plus `component:<name>` tokens. */
export function extractIssueTokens(issue: JiraIssue): string[] {
  const { text, components } = collectIssueText(issue);
  const tokens = new Set(extractTokens(text));
  for (const component of components) {
    tokens.add(`component:${component.toLowerCase()}`);
  }
  return [...tokens].sort();
}

// ---------------------------------------------------------------------------
// Jira access
// ---------------------------------------------------------------------------

/** Fetches all active (status category not Done) issues of a project, page by page. */
async function fetchActiveIssues(
  projectKey: string,
  client: JiraClient,
): Promise<{ issues: JiraIssue[]; truncated: boolean }> {
  const issues: JiraIssue[] = [];
  let nextPageToken: string | undefined;
  let truncated = false;

  do {
    const response = await client.requestJira(route`/rest/api/3/search/jql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        jql: `project = "${projectKey}" AND statusCategory != Done ORDER BY key ASC`,
        fields: SEARCH_FIELDS,
        maxResults: PAGE_SIZE,
        ...(nextPageToken ? { nextPageToken } : {}),
      }),
    });

    if (!response.ok) {
      throw new Error(`Jira search failed with status ${response.status}`);
    }

    const page = (await response.json()) as SearchResponse;
    issues.push(...(page.issues ?? []));
    nextPageToken = page.nextPageToken;

    if (issues.length >= MAX_ISSUES) {
      truncated = Boolean(nextPageToken) || issues.length > MAX_ISSUES;
      issues.length = Math.min(issues.length, MAX_ISSUES);
      break;
    }
  } while (nextPageToken);

  return { issues, truncated };
}

// ---------------------------------------------------------------------------
// Collision detection
// ---------------------------------------------------------------------------

/** Order-independent key for a pair of issues. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Pure function: given the fetched issues, finds verified collisions.
 * A verified collision = two distinct active issues sharing >= 1 token with no
 * issue link between them.
 */
export function analyzeIssues(
  projectKey: string,
  rawIssues: JiraIssue[],
  truncated = false,
): ProjectScan {
  const issues: ScannedIssue[] = rawIssues.map((issue) => ({
    key: issue.key,
    summary: issue.fields?.summary ?? "",
    status: issue.fields?.status?.name ?? "Unknown",
    assignee: issue.fields?.assignee?.displayName ?? null,
    assigneeAccountId: issue.fields?.assignee?.accountId ?? null,
    tokens: extractIssueTokens(issue),
  }));
  const byKey = new Map(issues.map((issue) => [issue.key, issue]));

  // Every pair of issues that already have a link, in any direction or link type.
  const linkedPairs = new Set<string>();
  for (const issue of rawIssues) {
    for (const link of issue.fields?.issuelinks ?? []) {
      const otherKey = link.inwardIssue?.key ?? link.outwardIssue?.key;
      if (otherKey) {
        linkedPairs.add(pairKey(issue.key, otherKey));
      }
    }
  }

  // Inverted index: token -> keys of the issues that mention it.
  const issuesByToken = new Map<string, string[]>();
  for (const issue of issues) {
    for (const token of issue.tokens) {
      const list = issuesByToken.get(token) ?? [];
      list.push(issue.key);
      issuesByToken.set(token, list);
    }
  }

  // For every token mentioned by 2+ issues, record the token against each issue pair.
  const sharedByPair = new Map<
    string,
    { a: string; b: string; tokens: Set<string> }
  >();
  for (const [token, keys] of issuesByToken) {
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const key = pairKey(keys[i], keys[j]);
        const entry = sharedByPair.get(key) ?? {
          a: keys[i],
          b: keys[j],
          tokens: new Set<string>(),
        };
        entry.tokens.add(token);
        sharedByPair.set(key, entry);
      }
    }
  }

  const collisions: Collision[] = [];
  let linkedOverlapCount = 0;
  for (const [key, entry] of sharedByPair) {
    if (linkedPairs.has(key)) {
      linkedOverlapCount++;
      continue;
    }
    collisions.push({
      sourceKey: entry.a,
      targetKey: entry.b,
      sourceSummary: byKey.get(entry.a)?.summary ?? "",
      targetSummary: byKey.get(entry.b)?.summary ?? "",
      sharedTokens: [...entry.tokens].sort(),
    });
  }

  // Most overlapping first; ties broken by key so the order is stable.
  collisions.sort(
    (x, y) =>
      y.sharedTokens.length - x.sharedTokens.length ||
      x.sourceKey.localeCompare(y.sourceKey) ||
      x.targetKey.localeCompare(y.targetKey),
  );

  return {
    projectKey,
    scannedAt: new Date().toISOString(),
    activeIssueCount: issues.length,
    truncated,
    issues,
    collisions,
    linkedOverlapCount,
  };
}

/** Scans every active issue of a project. */
export async function scanProject(
  projectKey: string,
  client: JiraClient,
): Promise<ProjectScan> {
  const key = normalizeProjectKey(projectKey);
  const { issues, truncated } = await fetchActiveIssues(key, client);
  return analyzeIssues(key, issues, truncated);
}

/** Collisions and tokens for one issue (used by the issue panel and the Rovo agent). */
export async function checkIssueCollisions(
  issueKey: string,
  projectKey: string,
  client: JiraClient,
): Promise<IssueCollisionResult> {
  return issueResultFromScan(issueKey, await scanProject(projectKey, client));
}

/** Pure part of `checkIssueCollisions`: picks one issue's view out of a finished project scan. */
export function issueResultFromScan(
  issueKey: string,
  scan: ProjectScan,
): IssueCollisionResult {
  const normalizedIssueKey = normalizeIssueKey(issueKey);
  const issue = scan.issues.find(
    (candidate) => candidate.key === normalizedIssueKey,
  );

  return {
    issueKey: normalizedIssueKey,
    projectKey: scan.projectKey,
    // A Done issue is not part of the active scan, so it cannot collide.
    isActive: Boolean(issue),
    tokens: issue?.tokens ?? [],
    collisions: scan.collisions.filter(
      (collision) =>
        collision.sourceKey === normalizedIssueKey ||
        collision.targetKey === normalizedIssueKey,
    ),
    scannedAt: scan.scannedAt,
  };
}

/** Finds active issues that mention the identifiers found in a free-text query. */
export async function checkResourceCollisions(
  projectKey: string,
  query: string,
  client: JiraClient,
): Promise<{
  projectKey: string;
  queryTokens: string[];
  matches: Array<{
    key: string;
    summary: string;
    status: string;
    sharedTokens: string[];
  }>;
}> {
  const scan = await scanProject(projectKey, client);
  const queryTokens = extractTokens(String(query ?? ""));
  const wanted = new Set(queryTokens);

  const matches = scan.issues
    .map((issue) => ({
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      sharedTokens: issue.tokens.filter((token) => wanted.has(token)),
    }))
    .filter((match) => match.sharedTokens.length > 0);

  return { projectKey: scan.projectKey, queryTokens, matches };
}

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------

/** Creates a "Relates" link between two issues. Jira enforces the caller's permissions. */
export async function linkIssues(
  sourceKey: string,
  targetKey: string,
  client: JiraClient,
): Promise<LinkResult> {
  const source = normalizeIssueKey(sourceKey);
  const target = normalizeIssueKey(targetKey);
  if (source === target) {
    return { success: false, message: "An issue cannot be linked to itself." };
  }

  const response = await client.requestJira(route`/rest/api/3/issueLink`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      type: { name: "Relates" },
      inwardIssue: { key: source },
      outwardIssue: { key: target },
    }),
  });

  if (response.status === 201) {
    return { success: true, message: `Linked ${source} and ${target}.` };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      success: false,
      message: "You do not have permission to link these issues.",
    };
  }
  return {
    success: false,
    message: `Jira could not create the link (status ${response.status}).`,
  };
}

// ---------------------------------------------------------------------------
// Cache (Forge key-value storage)
// ---------------------------------------------------------------------------

const cacheKey = (projectKey: string): string => `scan:${projectKey}`;

/** Reads the last stored snapshot for a project, if any. */
export async function getCachedSnapshot(
  projectKey: string,
): Promise<CachedSnapshot | undefined> {
  return (
    (await kvs.get<CachedSnapshot>(
      cacheKey(normalizeProjectKey(projectKey)),
    )) ?? undefined
  );
}

/**
 * Re-scans a project and stores the latest snapshot.
 * The snapshot holds issue keys and tokens only (no summaries), which keeps it small.
 *
 * @param minIntervalMs skip the scan when the cache is newer than this (protects against
 *   bursts of issue events). Returns null when skipped.
 */
export async function syncProjectCache(
  projectKey: string,
  client: JiraClient,
  minIntervalMs = 0,
): Promise<ProjectScan | null> {
  const key = normalizeProjectKey(projectKey);

  if (minIntervalMs > 0) {
    const cached = await getCachedSnapshot(key);
    if (cached && Date.now() - Date.parse(cached.scannedAt) < minIntervalMs) {
      return null;
    }
  }

  const scan = await scanProject(key, client);
  const snapshot: CachedSnapshot = {
    projectKey: key,
    scannedAt: scan.scannedAt,
    activeIssueCount: scan.activeIssueCount,
    linkedOverlapCount: scan.linkedOverlapCount,
    collisions: scan.collisions
      .slice(0, MAX_CACHED_COLLISIONS)
      .map((collision) => ({
        sourceKey: collision.sourceKey,
        targetKey: collision.targetKey,
        sharedTokens: collision.sharedTokens,
      })),
  };
  await kvs.set(cacheKey(key), snapshot);
  return scan;
}
