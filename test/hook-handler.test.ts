import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NeatlogsConfig } from "../src/config";
import { handleHook } from "../src/hook-handler";
import { SpanSpool } from "../src/spool";
import { StateStore } from "../src/state-store";
import {
  encodeTraceRequest,
  type ExportResult,
  type OtlpSpan,
  type SpanExportClient,
} from "../src/trace-shipper";

const config: NeatlogsConfig = {
  apiKey: "test-key",
  endpoint: "https://ingest.example.test",
  userId: "tester",
  debug: false,
};

describe("handleHook", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not turn a subagent-owned hook stream into sibling turn traces", async () => {
    const root = mkdtempSync(join(tmpdir(), "neatlogs-codex-handler-"));
    directories.push(root);
    const transcriptPath = join(root, "agent-rollout.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        timestamp: "2026-08-18T00:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "agent-thread",
          session_id: "parent-session",
          parent_thread_id: "parent-thread",
          thread_source: "subagent",
          source: { subagent: { thread_spawn: { agent_path: "/root/reviewer" } } },
        },
      })}\n`,
    );
    const state = new StateStore(root);
    const spool = new SpanSpool(root);
    const exporter: SpanExportClient = {
      exportSpans: vi.fn().mockResolvedValue("success"),
    };
    const dependencies = { config, state, spool, exporter, now: () => 1_000 };

    await handleHook(
      JSON.stringify({
        session_id: "parent-session",
        turn_id: "agent-turn",
        hook_event_name: "UserPromptSubmit",
        transcript_path: transcriptPath,
        prompt: "default",
      }),
      dependencies,
    );
    await handleHook(
      JSON.stringify({
        session_id: "parent-session",
        turn_id: "agent-turn",
        hook_event_name: "PostToolUse",
        transcript_path: transcriptPath,
        tool_name: "Bash",
        tool_use_id: "agent-tool",
        tool_response: { exit_code: 0, output: "ok" },
      }),
      dependencies,
    );
    await handleHook(
      JSON.stringify({
        session_id: "parent-session",
        turn_id: "agent-turn",
        hook_event_name: "Stop",
        transcript_path: transcriptPath,
        last_assistant_message: "Done",
      }),
      dependencies,
    );

    expect(exporter.exportSpans).not.toHaveBeenCalled();
    expect(spool.pendingFiles()).toEqual([]);
    expect(state.read("parent-session", "active-turn")).toBeUndefined();
  });

  it("exports low-cardinality Codex CLI workflowName and privacy-safe root session.name end-to-end", async () => {
    const root = mkdtempSync(join(tmpdir(), "neatlogs-codex-handler-naming-"));
    directories.push(root);
    const state = new StateStore(root);
    const spool = new SpanSpool(root);
    const calls: Array<{ workflowName?: string; spanNames: string[]; encoded: Uint8Array }> = [];
    const exporter: SpanExportClient = {
      exportSpans: vi.fn(
        async (spans: OtlpSpan[], workflowName?: string): Promise<ExportResult> => {
          calls.push({
            workflowName,
            spanNames: spans.map((s) => s.name),
            encoded: encodeTraceRequest(spans, workflowName),
          });
          return "success";
        },
      ),
    };
    const previousEnv = process.env.NEATLOGS_SESSION_NAME;
    delete process.env.NEATLOGS_SESSION_NAME;
    try {
      const dependencies = { config, state, spool, exporter, now: () => 2_000 };
      const runtimeSecret = ["sk", "proj", "HandlerLeakCheck123456"].join("-");

      await handleHook(
        JSON.stringify({
          session_id: "sess_fedcba987654",
          turn_id: "turn-1",
          hook_event_name: "UserPromptSubmit",
          cwd: "/Users/owner/acme-repo",
          prompt: `Do not leak ${runtimeSecret}`,
        }),
        dependencies,
      );
      await handleHook(
        JSON.stringify({
          session_id: "sess_fedcba987654",
          turn_id: "turn-1",
          hook_event_name: "Stop",
          cwd: "/Users/owner/acme-repo",
          last_assistant_message: "Done",
        }),
        dependencies,
      );

      expect(calls).toHaveLength(1);
      expect(calls[0].workflowName).toBe("Codex CLI");
      expect(calls[0].spanNames).toEqual([
        "codex",
        "acme-repo · fedcba98 · Turn 1",
        "neatlogs.trace.complete",
      ]);
      const encodedText = Buffer.from(calls[0].encoded).toString("utf8");
      expect(encodedText).toContain("Codex CLI");
      expect(encodedText).toContain("neatlogs.session.name");
      expect(encodedText).toContain("acme-repo · fedcba98");
    } finally {
      if (previousEnv === undefined) delete process.env.NEATLOGS_SESSION_NAME;
      else process.env.NEATLOGS_SESSION_NAME = previousEnv;
    }
  });
});
