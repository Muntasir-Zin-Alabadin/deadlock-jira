/**
 * Jira issue panel: "Deadlock Collision Check".
 *
 * Shows the technical identifiers found in the issue, and any other active issue that
 * shares one of them without being linked. Only UI Kit components from @forge/react are used.
 */
import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  LoadingButton,
  Heading,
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
import type { Collision, IssueCollisionResult, LinkResult } from "../types";

const App = () => {
  const [result, setResult] = useState<IssueCollisionResult | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  // Which pair is being linked right now, so only that button shows a busy state.
  const [linkingPair, setLinkingPair] = useState<string | null>(null);

  /** Asks the backend to scan the project and reports back for this issue. */
  const scan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setResult(await callResolver<IssueCollisionResult>("getIssueCollisions"));
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The scan failed. Please try again.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // Scan once when the panel opens.
  useEffect(() => {
    void scan();
  }, [scan]);

  /** Links this issue with a colliding one, then rescans so the pair disappears. */
  const link = async (collision: Collision) => {
    const pair = `${collision.sourceKey}|${collision.targetKey}`;
    setLinkingPair(pair);
    setError(null);
    try {
      const linkResult = await callResolver<LinkResult>("linkCollidingIssues", {
        sourceKey: collision.sourceKey,
        targetKey: collision.targetKey,
      });
      if (!linkResult.success) {
        setError(linkResult.message);
      } else {
        await scan();
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Linking failed. Please try again.",
      );
    } finally {
      setLinkingPair(null);
    }
  };

  if (loading && !result) {
    return <Spinner label="Scanning active issues" />;
  }

  return (
    <Stack space="space.200">
      {/* Header row: heading on the left, Rescan on the right. */}
      <Inline spread="space-between" alignBlock="center">
        <Heading size="small">Technical identifiers</Heading>
        <LoadingButton
          isLoading={loading}
          isDisabled={linkingPair !== null}
          onClick={() => scan()}
        >
          Rescan
        </LoadingButton>
      </Inline>

      {error && (
        <SectionMessage appearance="error" title="Something went wrong">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {result && !result.isActive && (
        <SectionMessage appearance="information" title="Issue is not active">
          <Text>Done issues are not checked for collisions.</Text>
        </SectionMessage>
      )}

      {result && result.isActive && (
        <>
          <Stack space="space.100">
            {result.tokens.length === 0 ? (
              <Text>
                No API routes, file paths, UPPER_SNAKE_CASE names or components
                were found in this issue.
              </Text>
            ) : (
              <Inline space="space.100" shouldWrap>
                {result.tokens.map((token) => (
                  <Lozenge key={token} appearance="inprogress">
                    {token}
                  </Lozenge>
                ))}
              </Inline>
            )}
          </Stack>

          <TeamworkGraphSummary context={result.teamworkGraph} />

          {result.collisions.length > 0 ? (
            <SectionMessage
              appearance="warning"
              title="Unlinked collisions found"
            >
              <Text>
                {`${result.collisions.length} active issue(s) share identifiers with ${result.issueKey} but are not linked to it.`}
              </Text>
            </SectionMessage>
          ) : (
            <SectionMessage appearance="success" title="No collisions">
              <Text>
                No active issue shares an identifier with this one without being
                linked.
              </Text>
            </SectionMessage>
          )}

          {result.collisions.map((collision) => {
            const pair = `${collision.sourceKey}|${collision.targetKey}`;
            // The "other" issue is whichever side of the pair is not the issue being viewed.
            const isSource = collision.sourceKey === result.issueKey;
            const otherKey = isSource
              ? collision.targetKey
              : collision.sourceKey;
            const otherSummary = isSource
              ? collision.targetSummary
              : collision.sourceSummary;

            return (
              <Stack key={pair} space="space.100">
                <Inline space="space.050" shouldWrap>
                  <Link href={`/browse/${otherKey}`} openNewTab>
                    {otherKey}
                  </Link>
                  <Text>{otherSummary}</Text>
                </Inline>
                <Inline space="space.100" shouldWrap>
                  {collision.sharedTokens.map((token) => (
                    <Lozenge key={token} appearance="removed">
                      {token}
                    </Lozenge>
                  ))}
                </Inline>
                <Inline>
                  <LoadingButton
                    appearance="primary"
                    isLoading={linkingPair === pair}
                    isDisabled={linkingPair !== null}
                    onClick={() => link(collision)}
                  >
                    Link Issue
                  </LoadingButton>
                </Inline>
              </Stack>
            );
          })}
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
