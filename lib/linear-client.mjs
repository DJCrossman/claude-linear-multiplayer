import { getAccessToken, SignInRequiredError } from "./linear-auth.mjs";
import { deleteTokens, loadTokens } from "./token-store.mjs";

const ISSUE_IDENTIFIER_PATTERN = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;

const ISSUE_BY_TEAM_AND_NUMBER_QUERY = `
  query IssueByTeamAndNumber($filter: IssueFilter!) {
    issues(filter: $filter, first: 1) {
      nodes { id identifier title url }
    }
  }
`;

const VIEWER_QUERY = `
  query Viewer {
    viewer { name organization { name urlKey } }
  }
`;

const WORKSPACE_QUERY = `
  query Workspace {
    organization { id name }
  }
`;

const CREATE_COMMENT_MUTATION = `
  mutation CreateComment($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment { id url createdAt }
    }
  }
`;

const THREAD_REPLIES_QUERY = `
  query ThreadReplies($rootCommentId: String!, $filter: CommentFilter!, $after: String) {
    comment(id: $rootCommentId) {
      children(filter: $filter, orderBy: createdAt, first: 50, after: $after) {
        nodes {
          id
          body
          createdAt
          url
          user { name guest app }
          botActor { name }
          externalUser { name }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

/** Returns the issue with a human identifier such as `ENG-123`, or null when the signed-in user cannot see one. */
export async function findIssueByIdentifier({ config, accessToken, identifier }) {
  const match = ISSUE_IDENTIFIER_PATTERN.exec(identifier ?? "");
  if (!match) {
    return null;
  }
  const data = await runLinearQuery({
    config,
    accessToken,
    query: ISSUE_BY_TEAM_AND_NUMBER_QUERY,
    variables: { filter: { team: { key: { eq: match[1].toUpperCase() } }, number: { eq: Number(match[2]) } } },
  });
  return data.issues.nodes[0] ?? null;
}

/** Returns who is signed in and to which Linear workspace. */
export async function loadViewer({ config, accessToken }) {
  const data = await runLinearQuery({ config, accessToken, query: VIEWER_QUERY, variables: {} });
  return {
    name: data.viewer.name,
    workspaceName: data.viewer.organization.name,
    workspaceUrlKey: data.viewer.organization.urlKey,
  };
}

/** Returns the Linear workspace `{ id, name }` an access token belongs to. */
export async function loadWorkspace({ config, accessToken }) {
  const data = await runLinearQuery({ config, accessToken, query: WORKSPACE_QUERY, variables: {} });
  return data.organization;
}

/** Posts a comment as whoever the access token belongs to and returns its `{ id, url, createdAt }`; `comment.id` is chosen by the caller so it can be recorded before the request. */
export async function createComment({ config, accessToken, comment }) {
  const data = await runLinearQuery({
    config,
    accessToken,
    query: CREATE_COMMENT_MUTATION,
    variables: { input: comment },
  });
  if (!data.commentCreate.success) {
    throw new Error("Linear did not create the comment.");
  }
  return data.commentCreate.comment;
}

/**
 * Posts a comment Claude wrote: as the Claude Multiplayer app when its sign-in exists, otherwise (or once that sign-in has
 * lapsed) as the signed-in user, under a bold "Claude:" label when `shouldLabelAsClaude` is set.
 */
export async function createClaudeComment({ config, dataDir, comment, shouldLabelAsClaude }) {
  try {
    return await createComment({ config, accessToken: await getAccessToken({ config, dataDir, actor: "app" }), comment });
  } catch (error) {
    if (!(error instanceof SignInRequiredError)) {
      throw error;
    }
  }
  return createComment({
    config,
    accessToken: await getAccessToken({ config, dataDir, actor: "user" }),
    comment: shouldLabelAsClaude ? { ...comment, body: `**Claude:**\n\n${comment.body}` } : comment,
  });
}

/** Returns the replies in a comment thread created after `since`, oldest first, each marked with who wrote it. */
export async function findThreadRepliesSince({ config, accessToken, rootCommentId, since }) {
  const replies = [];
  let after = null;
  let hasNextPage = true;
  while (hasNextPage) {
    const data = await runLinearQuery({
      config,
      accessToken,
      query: THREAD_REPLIES_QUERY,
      variables: { rootCommentId, filter: { createdAt: { gt: since } }, after },
    });
    for (const node of data.comment.children.nodes) {
      replies.push({
        id: node.id,
        body: node.body,
        createdAt: node.createdAt,
        url: node.url,
        authorName: node.user?.name ?? node.botActor?.name ?? node.externalUser?.name ?? "Unknown author",
        isFromWorkspaceMember:
          node.user !== null && !node.user.app && !node.user.guest && node.botActor === null && node.externalUser === null,
      });
    }
    hasNextPage = data.comment.children.pageInfo.hasNextPage;
    after = data.comment.children.pageInfo.endCursor;
  }
  return replies.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
}

/** Sends one GraphQL request to Linear and returns its `data`; a rejected access token (HTTP 401) ends the stored sign-in it belongs to. */
async function runLinearQuery({ config, accessToken, query, variables }) {
  const response = await fetch(config.apiUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 401) {
    for (const actor of ["user", "app"]) {
      if ((await loadTokens({ config, actor }))?.accessToken === accessToken) {
        await deleteTokens({ config, actor });
      }
    }
    throw new SignInRequiredError();
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (payload.errors?.length > 0) {
    throw new Error(
      `Linear API error (HTTP ${response.status}): ${payload.errors
        .map((error) => error.message)
        .join("; ")
        .slice(0, 300)}`,
    );
  }
  if (!response.ok || !payload.data) {
    throw new Error(`Linear API responded with HTTP ${response.status} and no data.`);
  }
  return payload.data;
}
