import { describe, expect, it } from "vitest";
import { generateText } from "ai";
import {
  agentModel,
  transientChatError,
  withChatReasoning
} from "@/agents/model";

/**
 * The model the built-ins run, pinned as literals rather than read off
 * `CHAT_MODEL`: asserting a constant equals itself would test nothing, and the
 * second spelling is where a change to the model registers as one.
 */

type ProviderOptions = Parameters<typeof generateText>[0]["providerOptions"];

/** One OpenAI Responses reply, as the provider's own parser reads it. */
function responsesReply(model: string) {
  return {
    id: "resp_test",
    object: "response",
    created_at: 0,
    status: "completed",
    model,
    output: [
      {
        type: "message",
        id: "msg_test",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }]
      }
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  };
}

/**
 * An `AI` binding that records what a catalog model sends it. An `openai/*`
 * slug goes down AI Gateway's provider-native path, which is `fetch`; `run` is
 * the Workers AI path and must not be taken.
 */
function recordingEnv() {
  const calls: {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }[] = [];
  const ai = {
    run: () => {
      throw new Error("an openai/* slug must not take the Workers AI run path");
    },
    fetch: async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body
      });
      return Response.json(responsesReply(String(body.model)));
    }
  };
  return { env: { AI: ai } as unknown as Env, calls };
}

describe("agentModel", () => {
  it("sends a built-in's turn to OpenAI gpt-6-luna on the default gateway, at max effort", async () => {
    const { env, calls } = recordingEnv();
    await generateText({
      model: agentModel(env, "https://gk.example#admin:7", {
        agent: "admin",
        taskId: "task-1",
        phase: "turn"
      }),
      prompt: "hi",
      // What Think hands the model call from the turn's config. Think types it
      // more loosely than `generateText` does, and passes it through as is.
      providerOptions: withChatReasoning(undefined)
        .providerOptions as ProviderOptions
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/gateways/default/openai/");
    expect(calls[0]?.url).toContain("responses");
    expect(calls[0]?.body).toEqual(
      expect.objectContaining({
        model: "gpt-6-luna",
        // The object's name, so every call it makes shares one prompt cache.
        prompt_cache_key: "https://gk.example#admin:7",
        reasoning: expect.objectContaining({ effort: "max" })
      })
    );
    // The log fields a `cf ai --meta` filter reads, as the gateway's headers.
    expect(calls[0]?.headers["cf-aig-metadata"]).toBe(
      JSON.stringify({ agent: "admin", taskId: "task-1", phase: "turn" })
    );
    expect(calls[0]?.headers["cf-aig-event-id"]).toBe("task-1");
  });
});

describe("withChatReasoning", () => {
  it("puts the effort on a turn core configured nothing for", () => {
    expect(withChatReasoning(undefined)).toEqual({
      providerOptions: { openai: { reasoningEffort: "max" } }
    });
  });

  it("keeps what core configured, and every other provider's options", () => {
    const tools = ["read"];
    expect(
      withChatReasoning({
        activeTools: tools,
        providerOptions: { cloudflare: { sessionAffinity: "x" } }
      })
    ).toEqual({
      activeTools: tools,
      providerOptions: {
        cloudflare: { sessionAffinity: "x" },
        openai: { reasoningEffort: "max" }
      }
    });
  });
});

describe("transientChatError", () => {
  it("continues a turn whose connection the platform dropped", () => {
    expect(transientChatError(new Error("Network connection lost."))).toBe(
      "transient"
    );
  });

  it("finds the drop through a wrapper's cause", () => {
    const wrapped = new Error("stream failed", {
      cause: new Error("Network connection lost.")
    });
    expect(transientChatError(wrapped)).toBe("transient");
  });

  it("has nothing to add about an application error", () => {
    expect(transientChatError(new Error("Invalid tool input"))).toBeUndefined();
  });
});
