import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

// Real in-process Gateway + mock OpenAI provider. The assistant final reply carries an
// UNQUOTED workspace-relative MEDIA path whose directory names contain spaces. Before the
// fix the parser splits it at each space, drops the file and leaves the filename tail in
// the caption; after the fix chat.history shows one clean attachment block.
it(
  "delivers an unquoted spaced relative MEDIA attachment through a real Gateway",
  { timeout: 120_000 },
  () =>
    withOpenClawTestState(kernelGatewayTestStateOptions("spaced-media-proof"), async () => {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "spaced-media-ws-"));
      const relDir = path.join("reports", "Sample Folder");
      const relFile = path.join(relDir, "Sample Report.pdf");
      await fs.mkdir(path.join(workspaceDir, relDir), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, relFile), "%PDF-1.4\nproof\n");
      const relDir2 = path.join("media", "First Album");
      await fs.mkdir(path.join(workspaceDir, relDir2), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, relDir2, "one.pdf"), "%PDF-1.4\none\n");
      await fs.mkdir(path.join(workspaceDir, "media", "Second Album"), { recursive: true });
      await fs.writeFile(
        path.join(workspaceDir, "media", "Second Album", "two.pdf"),
        "%PDF-1.4\ntwo\n",
      );

      // First a single spaced-relative attachment, then two on one line.
      let replyIndex = 0;
      const replies = [
        `Report ready\nMEDIA:reports/Sample Folder/Sample Report.pdf`,
        `Albums ready\nMEDIA:media/First Album/one.pdf media/Second Album/two.pdf`,
      ];
      const fixture = createChatFixture("spaced-media", {
        respond: async () => replies[replyIndex++] ?? "no reply",
        configure: (cfg) => ({
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: { ...cfg.agents?.defaults, workspace: workspaceDir, skipBootstrap: true },
          },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const client = fixture.client;
          const created = await client.request<{ key: string }>("sessions.create", {
            agentId: "main",
            label: "Spaced media proof",
          });
          const sendAndRead = async (message: string) => {
            const runId = randomUUID();
            await client.request("chat.send", {
              sessionKey: created.key,
              message,
              idempotencyKey: runId,
            });
            await client.request("agent.wait", { runId, timeoutMs: 60_000 }, { timeoutMs: 65_000 });
            const history = await client.request<{
              messages: Array<{ role: string; content: unknown }>;
            }>("chat.history", { sessionKey: created.key, limit: 20 });
            return history.messages.findLast((m) => m.role === "assistant")?.content;
          };

          // One file: complete attachment, clean caption, no split/leftover.
          const single = await sendAndRead("produce the report attachment");
          // eslint-disable-next-line no-console
          console.log("PROOF single content:", JSON.stringify(single));
          expect(single).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "attachment",
                attachment: expect.objectContaining({ label: "Sample Report.pdf" }),
              }),
            ]),
          );
          expect(JSON.stringify(single)).not.toContain("MEDIA:");
          expect(JSON.stringify(single)).not.toContain("attachment_error");

          // Two files on one line: both attachments, still clean.
          const two = await sendAndRead("produce the album attachments");
          // eslint-disable-next-line no-console
          console.log("PROOF two content:", JSON.stringify(two));
          expect(two).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "attachment",
                attachment: expect.objectContaining({ label: "one.pdf" }),
              }),
              expect.objectContaining({
                type: "attachment",
                attachment: expect.objectContaining({ label: "two.pdf" }),
              }),
            ]),
          );
          expect(JSON.stringify(two)).not.toContain("MEDIA:");
          expect(JSON.stringify(two)).not.toContain("attachment_error");
        },
        () => fixture.close(),
        () => fs.rm(workspaceDir, { recursive: true, force: true }),
      );
    }),
);
