/**
 * Small "Teamwork Graph Context" block shared by the issue panel and the project page.
 * A green badge means the numbers came from Teamwork Graph; a grey badge means the graph
 * had nothing (or failed) and the app fell back to its own scan.
 */
import React from "react";
import { Heading, Inline, Lozenge, Stack, Text } from "@forge/react";
import type { TeamworkGraphContext } from "../types";

export const TeamworkGraphSummary = ({
  context,
}: {
  context: TeamworkGraphContext | undefined;
}) => {
  // Older or partial responses may not include the context at all.
  if (!context) {
    return null;
  }

  return (
    <Stack space="space.100">
      <Heading size="small">Teamwork Graph Context</Heading>
      <Inline space="space.100" shouldWrap>
        {context.source === "teamwork-graph" ? (
          <Lozenge appearance="success" isBold>
            Teamwork Graph
          </Lozenge>
        ) : (
          <Lozenge appearance="default">Fallback scan</Lozenge>
        )}
        <Lozenge appearance={context.crossAssignee ? "moved" : "default"}>
          {context.crossAssignee ? "Multiple assignees" : "Single assignee"}
        </Lozenge>
      </Inline>
      <Text>{context.summary}</Text>
    </Stack>
  );
};
