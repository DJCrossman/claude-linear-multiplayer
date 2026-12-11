import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, afterEach, before, describe, it } from "node:test";
import { SignInRequiredError } from "../lib/linear-auth.mjs";
import { createComment, findIssueByIdentifier, findThreadRepliesSince, loadViewer } from "../lib/linear-client.mjs";
import { deleteTokens, loadTokens, saveTokens } from "../lib/token-store.mjs";

describe("linear client", () => {
  let server;
  let config;
  let requests;
  let answers;

  before(async () => {
    server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
      }
      requests.push({ authorization: request.headers.authorization, ...JSON.parse(body) });
      const answer = answers.shift() ?? { status: 500, payload: {} };
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.payload));
    });
    server.listen({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    config = {
      apiUrl: `http://127.0.0.1:${server.address().port}/graphql`,
      clientId: "test-client",
      keychainService: `claude-linear-multiplayer-test-${randomUUID()}`,
    };
    requests = [];
    answers = [];
  });

  afterEach(() => {
    requests.length = 0;
    answers.length = 0;
  });

  after(async () => {
    server.close();
    server.closeAllConnections();
    if (process.platform === "darwin") {
      await deleteTokens({ actor: "user", config });
      await deleteTokens({ actor: "app", config });
    }
  });

  it("looks an issue up by team key and number, sending the access token as a bearer", async () => {
    answers.push({
      status: 200,
      payload: { data: { issues: { nodes: [{ id: "issue-uuid", identifier: "ENG-123", title: "Fix the gate", url: "u" }] } } },
    });

    const issue = await findIssueByIdentifier({ config, accessToken: "test-access-token", identifier: "eng-123" });

    assert.deepEqual(issue, { id: "issue-uuid", identifier: "ENG-123", title: "Fix the gate", url: "u" });
    assert.equal(requests[0].authorization, "Bearer test-access-token");
    assert.deepEqual(requests[0].variables, { filter: { team: { key: { eq: "ENG" } }, number: { eq: 123 } } });
  });

  it("returns null for an issue the signed-in user cannot see, and asks nothing for a malformed identifier", async () => {
    answers.push({ status: 200, payload: { data: { issues: { nodes: [] } } } });

    assert.equal(await findIssueByIdentifier({ config, accessToken: "test-access-token", identifier: "ENG-999" }), null);
    assert.equal(await findIssueByIdentifier({ config, accessToken: "test-access-token", identifier: "not an id" }), null);
    assert.equal(requests.length, 1);
  });

  it("names the signed-in person and their workspace", async () => {
    answers.push({
      status: 200,
      payload: { data: { viewer: { name: "Jane Doe", organization: { name: "Acme", urlKey: "acme" } } } },
    });

    assert.deepEqual(await loadViewer({ config, accessToken: "test-access-token" }), {
      name: "Jane Doe",
      workspaceName: "Acme",
      workspaceUrlKey: "acme",
    });
  });

  it("posts a comment with the caller's id and fails when Linear does not create it", async () => {
    answers.push({
      status: 200,
      payload: { data: { commentCreate: { success: true, comment: { id: "comment-uuid", url: "comment-url" } } } },
    });
    answers.push({ status: 200, payload: { data: { commentCreate: { success: false, comment: null } } } });
    const comment = { id: "comment-uuid", issueId: "issue-uuid", parentId: "root-uuid", body: "Hello" };

    assert.deepEqual(await createComment({ config, accessToken: "test-access-token", comment }), {
      id: "comment-uuid",
      url: "comment-url",
    });
    assert.deepEqual(requests[0].variables, { input: comment });
    await assert.rejects(createComment({ config, accessToken: "test-access-token", comment }), /did not create/);
  });

  it("returns every new reply oldest first across pages and marks who is a workspace member", async () => {
    const member = { name: "Jane Doe", guest: false, app: false };
    answers.push({
      status: 200,
      payload: {
        data: {
          comment: {
            children: {
              nodes: [
                { id: "c4", body: "from a bot", createdAt: "2026-12-10T17:04:00.000Z", url: "u4", user: null, botActor: { name: "Deploy Bot" }, externalUser: null },
                { id: "c3", body: "from a guest", createdAt: "2026-12-10T17:03:00.000Z", url: "u3", user: { name: "Guest Person", guest: true, app: false }, botActor: null, externalUser: null },
              ],
              pageInfo: { hasNextPage: true, endCursor: "page-2" },
            },
          },
        },
      },
    });
    answers.push({
      status: 200,
      payload: {
        data: {
          comment: {
            children: {
              nodes: [
                { id: "c2", body: "from an app user", createdAt: "2026-12-10T17:02:00.000Z", url: "u2", user: { name: "Some App", guest: false, app: true }, botActor: null, externalUser: null },
                { id: "c1", body: "from a member", createdAt: "2026-12-10T17:01:00.000Z", url: "u1", user: member, botActor: null, externalUser: null },
                { id: "c0", body: "from outside", createdAt: "2026-12-10T17:00:30.000Z", url: "u0", user: null, botActor: null, externalUser: { name: "Customer" } },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    });

    const replies = await findThreadRepliesSince({
      config,
      accessToken: "test-access-token",
      rootCommentId: "root-uuid",
      since: "2026-12-10T17:00:00.000Z",
    });

    assert.deepEqual(
      replies.map((reply) => [reply.id, reply.authorName, reply.isFromWorkspaceMember]),
      [
        ["c0", "Customer", false],
        ["c1", "Jane Doe", true],
        ["c2", "Some App", false],
        ["c3", "Guest Person", false],
        ["c4", "Deploy Bot", false],
      ],
    );
    assert.deepEqual(requests[0].variables, {
      rootCommentId: "root-uuid",
      filter: { createdAt: { gt: "2026-12-10T17:00:00.000Z" } },
      after: null,
    });
    assert.equal(requests[1].variables.after, "page-2");
  });

  it("reports a GraphQL error and an HTTP failure without the access token", async () => {
    answers.push({ status: 400, payload: { errors: [{ message: "Field does not exist" }] } });
    answers.push({ status: 500, payload: {} });

    await assert.rejects(loadViewer({ config, accessToken: "test-access-token" }), (error) => {
      assert.match(error.message, /Field does not exist/);
      assert.doesNotMatch(error.message, /test-access-token/);
      return true;
    });
    await assert.rejects(loadViewer({ config, accessToken: "test-access-token" }), /HTTP 500/);
  });

  it("ends the stored sign-in when Linear rejects the access token", { skip: process.platform !== "darwin" }, async () => {
    await saveTokens({
      actor: "user",
      config,
      tokens: { accessToken: "test-access-token", refreshToken: "test-refresh-token", expiresAt: Date.now() + 3_600_000 },
    });
    answers.push({ status: 401, payload: { errors: [{ message: "Authentication required" }] } });

    await assert.rejects(loadViewer({ config, accessToken: "test-access-token" }), SignInRequiredError);
    assert.equal(await loadTokens({ actor: "user", config }), null);
  });

  it("ends only the app's sign-in when Linear rejects the app's access token", { skip: process.platform !== "darwin" }, async () => {
    for (const actor of ["user", "app"]) {
      await saveTokens({
        actor,
        config,
        tokens: { accessToken: `test-${actor}-access-token`, refreshToken: "test-refresh-token", expiresAt: Date.now() + 3_600_000 },
      });
    }
    answers.push({ status: 401, payload: { errors: [{ message: "Authentication required" }] } });

    await assert.rejects(
      loadViewer({ config, accessToken: "test-app-access-token" }),
      (error) => error instanceof SignInRequiredError && error.message.includes("/linear-multiplayer:sign-in app"),
    );
    assert.equal(await loadTokens({ actor: "app", config }), null);
    assert.equal((await loadTokens({ actor: "user", config })).accessToken, "test-user-access-token");
  });
});
