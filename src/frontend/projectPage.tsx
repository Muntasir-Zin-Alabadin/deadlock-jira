/**
 * Jira project page: "Deadlock Radar".
 *
 * Gives a project-wide view of active issues that touch the same technical identifiers
 * without being linked, with one-click linking. Only UI Kit components from @forge/react are used.
 */
import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  LoadingButton,
  DynamicTable,
  Heading,
  Image,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from "@forge/react";
import { callResolver } from "./callResolver";
import { TeamworkGraphSummary } from "./TeamworkGraphSummary";
import type { Collision, LinkResult, ProjectScan } from "../types";

/** Max issues drawn in the diagram. More than this becomes unreadable. */
const MAX_DIAGRAM_NODES = 12;

/** Escapes text so it is safe inside SVG markup (component names can contain any character). */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Which kinds of token are the most informative to show on an edge, best first. */
const LABEL_PRIORITY = ["route:", "file:", "ident:", "component:"];

/**
 * Text for an edge: the most informative shared token without its "route:" style prefix
 * (for example "/api/auth/login"), shortened if long, plus "+N" when more tokens are shared.
 */
function edgeLabel(collision: Collision): string {
  const rank = (token: string) => {
    const index = LABEL_PRIORITY.findIndex((prefix) =>
      token.startsWith(prefix),
    );
    return index === -1 ? LABEL_PRIORITY.length : index;
  };
  const best =
    [...collision.sharedTokens].sort((x, y) => rank(x) - rank(y))[0] ?? "";
  const plain = best.slice(best.indexOf(":") + 1);
  const short = plain.length > 30 ? `${plain.slice(0, 29)}…` : plain;
  const extra = collision.sharedTokens.length - 1;
  return extra > 0 ? `${short} +${extra}` : short;
}

/**
 * Builds a data URI with an SVG diagram: one node per issue on a circle and one line per
 * collision. Issue keys are validated by the backend (PROJ-123), so they are safe to embed.
 */
function buildCollisionDiagram(collisions: Collision[]): string {
  const size = 560;
  const center = size / 2;
  const radius = 200;

  // Take collisions in order (most overlapping first) until we reach the node limit.
  const nodeKeys: string[] = [];
  const edges: Collision[] = [];
  for (const collision of collisions) {
    const missing = [collision.sourceKey, collision.targetKey].filter(
      (key) => !nodeKeys.includes(key),
    );
    if (nodeKeys.length + missing.length > MAX_DIAGRAM_NODES) {
      continue;
    }
    nodeKeys.push(...missing);
    edges.push(collision);
  }

  const position = (key: string) => {
    const angle =
      (2 * Math.PI * nodeKeys.indexOf(key)) / nodeKeys.length - Math.PI / 2;
    return {
      x: center + radius * Math.cos(angle),
      y: center + radius * Math.sin(angle),
    };
  };

  // Each edge is a red line plus a label with the shared token, rotated to run along the line.
  const lines = edges
    .map((edge) => {
      const a = position(edge.sourceKey);
      const b = position(edge.targetKey);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      // Angle of the line in degrees. Flip upside-down text so it always reads left to right.
      let angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      if (angle > 90) angle -= 180;
      if (angle < -90) angle += 180;

      return (
        `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="#DE350B" stroke-width="2" stroke-opacity="0.75"/>` +
        // A white outline (stroke drawn under the fill) keeps the label readable over the line.
        `<text x="${midX.toFixed(1)}" y="${midY.toFixed(1)}" transform="rotate(${angle.toFixed(1)} ${midX.toFixed(1)} ${midY.toFixed(1)})" dy="-4" font-size="11" font-weight="bold" font-family="Arial, sans-serif" text-anchor="middle" fill="#AE2A19" stroke="#FFFFFF" stroke-width="3" paint-order="stroke">${escapeXml(edgeLabel(edge))}</text>`
      );
    })
    .join("");

  const nodes = nodeKeys
    .map((key) => {
      const p = position(key);
      return (
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="7" fill="#0C66E4"/>` +
        `<text x="${p.x.toFixed(1)}" y="${(p.y - 12).toFixed(1)}" font-size="11" font-family="Arial, sans-serif" text-anchor="middle" fill="#172B4D">${key}</text>`
      );
    })
    .join("");

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<rect width="${size}" height="${size}" fill="#FFFFFF"/>${lines}${nodes}</svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** One summary number with its label. */
const Stat = ({ label, value }: { label: string; value: number }) => (
  <Stack space="space.0">
    <Heading size="large">{String(value)}</Heading>
    <Text>{label}</Text>
  </Stack>
);

const App = () => {
  const [scan, setScan] = useState<ProjectScan | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [linkingPair, setLinkingPair] = useState<string | null>(null);

  /** Scans every active issue in the project. */
  const runScan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setScan(await callResolver<ProjectScan>("getProjectDeadlocks"));
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The scan failed. Please try again.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // Scan once when the page opens.
  useEffect(() => {
    void runScan();
  }, [runScan]);

  /** Links a colliding pair, then rescans so the row disappears. */
  const link = async (collision: Collision) => {
    const pair = `${collision.sourceKey}|${collision.targetKey}`;
    setLinkingPair(pair);
    setError(null);
    try {
      const result = await callResolver<LinkResult>("linkCollidingIssues", {
        sourceKey: collision.sourceKey,
        targetKey: collision.targetKey,
      });
      if (!result.success) {
        setError(result.message);
      } else {
        await runScan();
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Linking failed. Please try again.",
      );
    } finally {
      setLinkingPair(null);
    }
  };

  if (loading && !scan) {
    return <Spinner label="Scanning project" />;
  }

  // Table definition: a header row and one row per unlinked collision.
  const head = {
    cells: [
      { key: "source", content: "Issue" },
      { key: "target", content: "Collides with" },
      { key: "tokens", content: "Shared identifiers" },
      { key: "action", content: "Action" },
    ],
  };

  const rows = (scan?.collisions ?? []).map((collision) => {
    const pair = `${collision.sourceKey}|${collision.targetKey}`;
    return {
      key: pair,
      cells: [
        {
          key: "source",
          content: (
            <Inline space="space.050" shouldWrap>
              <Link href={`/browse/${collision.sourceKey}`} openNewTab>
                {collision.sourceKey}
              </Link>
              <Text>{collision.sourceSummary}</Text>
            </Inline>
          ),
        },
        {
          key: "target",
          content: (
            <Inline space="space.050" shouldWrap>
              <Link href={`/browse/${collision.targetKey}`} openNewTab>
                {collision.targetKey}
              </Link>
              <Text>{collision.targetSummary}</Text>
            </Inline>
          ),
        },
        {
          key: "tokens",
          content: (
            <Inline space="space.050" shouldWrap>
              {collision.sharedTokens.map((token) => (
                <Lozenge key={token} appearance="removed">
                  {token}
                </Lozenge>
              ))}
            </Inline>
          ),
        },
        {
          key: "action",
          content: (
            <LoadingButton
              appearance="primary"
              isLoading={linkingPair === pair}
              isDisabled={linkingPair !== null}
              onClick={() => link(collision)}
            >
              Link Issues
            </LoadingButton>
          ),
        },
      ],
    };
  });

  return (
    <Stack space="space.300">
      {error && (
        <SectionMessage appearance="error" title="Something went wrong">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {scan && (
        <>
          <Inline spread="space-between" alignBlock="center">
            <Inline space="space.400" alignBlock="center">
              <Stat label="Active Work Items" value={scan.activeIssueCount} />
              <Stat label="Verified Deadlocks" value={scan.collisions.length} />
              <Stat label="Explicitly Linked" value={scan.linkedOverlapCount} />
            </Inline>
            <LoadingButton
              isLoading={loading}
              isDisabled={linkingPair !== null}
              onClick={() => runScan()}
            >
              Scan Project
            </LoadingButton>
          </Inline>

          <TeamworkGraphSummary context={scan.teamworkGraph} />

          {scan.truncated && (
            <SectionMessage appearance="warning" title="Large project">
              <Text>
                Only the first active issues were scanned. Results may be
                incomplete.
              </Text>
            </SectionMessage>
          )}

          {scan.collisions.length === 0 ? (
            <SectionMessage appearance="success" title="No deadlocks">
              <Text>
                No active issues share technical identifiers without being
                linked.
              </Text>
            </SectionMessage>
          ) : (
            <>
              <Image
                src={buildCollisionDiagram(scan.collisions)}
                alt="Diagram of issues connected by unlinked collisions"
              />
              <DynamicTable
                head={head}
                rows={rows}
                rowsPerPage={10}
                emptyView={<Text>No collisions</Text>}
              />
            </>
          )}
        </>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
