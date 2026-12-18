# Deadlock

Deadlock is an Atlassian Forge app for Jira that finds **hidden collisions between active work items**.
Two issues collide when they mention the same technical identifier (an API route, a file path, an
`UPPER_SNAKE_CASE` schema or env name, or a Jira component) but nobody has linked them.

It is serverless, written in TypeScript with UI Kit, and makes **no external network calls**
(no `remotes`, no `permissions.external`), so it stays eligible for "Runs on Atlassian".

## What it ships

| Surface                                | Module                  | What it does                                                                                                                              |
| -------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Issue panel "Deadlock Collision Check" | `jira:issuePanel`       | Shows the issue's identifiers, unlinked collisions with the exact shared tokens, **Link Issue** and **Rescan** buttons.                   |
| Project page "Deadlock Radar"          | `jira:projectPage`      | Stats, an SVG collision diagram with the shared token on each edge, a table of all collisions with **Link Issues**, and **Scan Project**. |
| Issue trigger                          | `trigger`               | On issue create/update, refreshes a cached scan snapshot in Forge storage.                                                                |
| Rovo agent "Deadlock"                  | `rovo:agent` + `action` | Assignable agent with `scan-issue-collisions` and `link-colliding-issues`.                                                                |
| MCP server "Deadlock Collision MCP"    | `rovo:mcp` + `action`   | Tools `check_resource_collisions` (`projectKey`, `query`) and `get_project_deadlocks` (`projectKey`).                                     |

## Architecture

```
src/
  index.ts                      Backend entry: resolvers, issue trigger, Rovo actions, MCP tools
  types.ts                      Types shared by backend and frontends
  services/
    collisionEngine.ts          Deterministic engine: ADF -> text -> tokens -> collisions, linking, cache
    teamworkGraph.ts            Best-effort Teamwork Graph context with safe fallback
  frontend/
    index.tsx                   Issue panel UI
    projectPage.tsx             Radar UI (stats, SVG diagram, table)
    TeamworkGraphSummary.tsx    "Teamwork Graph Context" badge shared by both UIs
    callResolver.ts             Small wrapper around @forge/bridge invoke
    assets/deadlock-icon.svg    Module icon (resource `app-assets`)
```

**Detection (no AI, same input gives same output)**

1. Fetch active issues (`statusCategory != Done`) with `POST /rest/api/3/search/jql`
   (summary, description, comments, components, issue links, status, assignee). Capped at 500 issues.
2. Convert ADF descriptions and comments to plain text, then extract normalized tokens:
   - `route:` API routes such as `/api/auth/login` or `POST /v1/orders`
   - `file:` paths such as `src/db/schema.prisma` (noise like `package.json` is ignored)
   - `ident:` `UPPER_SNAKE_CASE` names with an underscore, length 4 or more (noise like `HTTP_` words is ignored)
   - `component:` Jira component names
3. A **verified collision** is a pair of distinct active issues that share at least one token
   and have **no** issue link between them. Pairs that overlap but are already linked are counted as "Explicitly Linked".

**Permissions model.** User-facing paths (resolvers, Rovo actions, MCP tools) call Jira with `asUser()`,
so Jira enforces what the person may see and change. Only the issue trigger uses `asApp()`; it stores
issue keys and tokens (no summaries) in Forge storage and nothing from it is shown to users.

**Teamwork Graph context.** For the assignees of colliding issues, `teamworkGraph.ts` calls the
`atlassianUserAssignedJiraWorkItems` curated query through `api.asUser().requestTeamworkGraph`.
The UIs show a green **Teamwork Graph** badge when the graph returned data, otherwise a grey
**Fallback scan** badge. Empty or unindexed graphs, ungranted scopes and errors never break the app.

Scopes: `read:jira-work`, `write:jira-work`, `storage:app`, `read:graph:issue:jira`,
`read:graph:project:jira`, `read:graph:user:atlassian`.

## Setup

Requirements: Node.js 24, the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/)
(`forge login` done), and a Jira Cloud site you can install apps on.

```bash
npm install
npm run typecheck        # TypeScript, must report no errors
forge lint               # manifest and code checks
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira -e development
```

After changing scopes or modules, redeploy and upgrade the installation:

```bash
forge deploy --non-interactive -e development
forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira -e development
```

For live development use `forge tunnel`. Restart it after any `manifest.yml` change.

## Judge testing guide

1. **Create test data.** In one Jira project, create two issues that are _not linked_ and are not Done:
   - Issue A, description: `Rate limit the login endpoint: POST /api/auth/login in src/auth/loginHandler.ts`
   - Issue B, comment or description: `Add MFA step to /api/auth/login, uses AUTH_TOKEN_TTL`
     Optionally assign them to different people and give both the same component.
2. **Issue panel.** Open issue A. Expected: `route:/api/auth/login` and other tokens as blue badges, a
   yellow "Unlinked collisions found" message, issue B listed with the shared token, and a **Link Issue** button.
3. **Link.** Click **Link Issue**. The pair disappears after the automatic rescan, and issue A now shows a "Relates" link in Jira.
4. **Radar.** Open the project, then **Deadlock Radar** in the project navigation. Expected: stats
   (Active Work Items, Verified Deadlocks, Explicitly Linked), a diagram where each red edge is labelled with the
   shared token (for example `/api/auth/login`), and a table with **Link Issues** buttons. Click **Scan Project** to refresh.
5. **Teamwork Graph badge.** On both views, the "Teamwork Graph Context" block shows **Teamwork Graph**
   (green) if the site's graph has data for the assignees, or **Fallback scan** (grey) on a fresh site.
   A **Multiple assignees** badge appears when colliding issues have different assignees.
   Admins can grant or withhold the graph scopes in Atlassian Administration > Connected apps.
6. **Rovo agent.** In Rovo chat, assign or pick the **Deadlock** agent on an issue and ask
   "Does this issue collide with other active work?". It calls `scan-issue-collisions`. Ask it to link a pair to test `link-colliding-issues`.
7. **MCP.** In Atlassian Administration > Connected apps, enable the tools of Deadlock, then connect an
   MCP client to `https://mcp.atlassian.com/forge/eceadb6d-33bb-4d3f-b7f0-22b641e69f97`. Call
   `get_project_deadlocks` with your `projectKey`, or `check_resource_collisions` with a query such as `POST /api/auth/login`.
8. **Cache.** Create or edit an issue, then check logs with `forge logs -e development`. You should see
   `Deadlock: cached <KEY>: N unlinked collisions.` (scans are skipped if the project was scanned in the last 15 seconds).

## Limits and notes

- Scans cover at most 500 active issues per project; the radar shows a warning when the cap is hit.
- Teamwork Graph reads are read-only, permission-filtered for the viewing user, and limited to 25 work items per assignee and 10 assignees per request.
- `rovo:mcp` is a Preview feature. Starting 5 Jan 2027, apps with a `rovo:mcp` module must also define `app.rovo`
  metadata; add it once your Forge CLI version supports it (`npm install -g @forge/cli@latest`).
