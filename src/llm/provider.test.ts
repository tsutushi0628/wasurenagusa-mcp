import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: {
    llmProvider: "gemini" as "gemini" | "openai" | "anthropic",
    llmModel: undefined as string | undefined,
    llmFallbackModel: undefined as string | undefined,
    geminiApiKey: "",
    openaiApiKey: "",
    anthropicApiKey: "",
  },
}));

vi.mock("../config.js", () => ({ config: mockConfig }));

import {
  createEmbedTextFn,
  createGenerateTextFn,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_MODELS,
  resetLLMCache,
  setFetchForTesting,
} from "./provider.js";

const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const modelList = {
  data: [
    { id: "claude-haiku-old", created_at: "2025-10-15T00:00:00Z" },
    { id: "claude-opus-new", created_at: "2026-12-21T00:00:00Z" },
    { id: "claude-haiku-new", created_at: "2026-10-07T18:00:00Z" },
  ],
};

type Captured = { url: string; init: RequestInit };

function fakeFetch(body: unknown, status = 200): { calls: Captured[]; fn: typeof fetch } {
  const calls: Captured[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === MODELS_URL) return new Response(JSON.stringify(modelList), { status: 200 });
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { calls, fn };
}

function headersOf(call: Captured): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

describe("llm/provider（各社 REST API の直接呼び出し）", () => {
  beforeEach(() => {
    mockConfig.llmProvider = "gemini";
    mockConfig.llmModel = undefined;
    mockConfig.llmFallbackModel = undefined;
    mockConfig.geminiApiKey = "";
    mockConfig.openaiApiKey = "";
    mockConfig.anthropicApiKey = "";
  });

  afterEach(() => {
    resetLLMCache();
  });

  it("API キーが一つもなければ従来どおりの文言で throw する", () => {
    expect(() => createGenerateTextFn()).toThrow(
      "No LLM API key configured. Set one of: GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY"
    );
    expect(() => createEmbedTextFn()).toThrow("No LLM API key configured");
  });

  it("Gemini: v1beta の generateContent に x-goog-api-key で送り、思考以外の text を連結して返す", async () => {
    mockConfig.geminiApiKey = "g-key";
    const { calls, fn } = fakeFetch({
      candidates: [{ content: { parts: [{ text: "考え中", thought: true }, { text: "こん" }, { text: "にちは" }] } }],
    });
    setFetchForTesting(fn);

    const text = await createGenerateTextFn()("やあ");

    expect(text).toBe("こんにちは");
    expect(calls[0].url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODELS.gemini}:generateContent`
    );
    expect(headersOf(calls[0])["x-goog-api-key"]).toBe("g-key");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      contents: [{ role: "user", parts: [{ text: "やあ" }] }],
    });
  });

  it("OpenAI: chat/completions に Bearer で送り、最初の choice の本文を返す", async () => {
    mockConfig.llmProvider = "openai";
    mockConfig.llmModel = "gpt-test";
    mockConfig.openaiApiKey = "o-key";
    const { calls, fn } = fakeFetch({ choices: [{ message: { content: "ok" } }] });
    setFetchForTesting(fn);

    const text = await createGenerateTextFn()("hi");

    expect(text).toBe("ok");
    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(headersOf(calls[0]).Authorization).toBe("Bearer o-key");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: "gpt-test",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("Anthropic: messages に x-api-key と版ヘッダで送り、max_tokens は 4096、text ブロックを連結して返す", async () => {
    mockConfig.llmProvider = "anthropic";
    mockConfig.anthropicApiKey = "a-key";
    const { calls, fn } = fakeFetch({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] });
    setFetchForTesting(fn);

    const text = await createGenerateTextFn()("hi");

    expect(text).toBe("ab");
    expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(headersOf(calls[0])["x-api-key"]).toBe("a-key");
    expect(headersOf(calls[0])["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: "claude-haiku-new",
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("失敗応答は状態コードつきで throw する", async () => {
    mockConfig.geminiApiKey = "g-key";
    setFetchForTesting(fakeFetch({ error: "bad" }, 500).fn);

    await expect(createGenerateTextFn()("x")).rejects.toThrow("LLM API request failed: 500");
  });

  describe("Anthropic のクレジット切れで OpenAI に切り替える", () => {
    const creditError = { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } };

    function routedFetch(anthropic: { body: unknown; status: number }): { urls: string[]; bodies: unknown[]; fn: typeof fetch } {
      const urls: string[] = [];
      const bodies: unknown[] = [];
      const fn = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url) === MODELS_URL) return new Response(JSON.stringify(modelList), { status: 200 });
        urls.push(String(url));
        bodies.push(JSON.parse(String(init?.body)));
        if (String(url).includes("anthropic.com")) return new Response(JSON.stringify(anthropic.body), { status: anthropic.status });
        return new Response(JSON.stringify({ choices: [{ message: { content: "openai の答え" } }] }), { status: 200 });
      }) as typeof fetch;
      return { urls, bodies, fn };
    }

    beforeEach(() => {
      mockConfig.llmProvider = "anthropic";
      mockConfig.anthropicApiKey = "a-key";
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("400 の credit balance で OpenAI に切り替え、2回目からは Anthropic を呼ばない", async () => {
      mockConfig.openaiApiKey = "o-key";
      mockConfig.llmFallbackModel = "fallback-model";
      const { urls, bodies, fn } = routedFetch({ body: creditError, status: 400 });
      setFetchForTesting(fn);
      const generate = createGenerateTextFn();

      expect(await generate("1回目")).toBe("openai の答え");
      expect(await generate("2回目")).toBe("openai の答え");

      expect(urls).toEqual([
        "https://api.anthropic.com/v1/messages",
        "https://api.openai.com/v1/chat/completions",
        "https://api.openai.com/v1/chat/completions",
      ]);
      expect(bodies[1]).toEqual({ model: "fallback-model", messages: [{ role: "user", content: "1回目" }] });
      expect(process.stderr.write).toHaveBeenCalledTimes(1);
    });

    it("切り替え先のモデルを指定しなければ OpenAI の既定モデルを使う", async () => {
      mockConfig.openaiApiKey = "o-key";
      const { bodies, fn } = routedFetch({ body: creditError, status: 400 });
      setFetchForTesting(fn);

      await createGenerateTextFn()("x");

      expect((bodies[1] as { model: string }).model).toBe(DEFAULT_MODELS.openai);
    });

    it.each([
      ["429", 429, { error: { message: "rate limited" } }],
      ["credit balance を含まない 400", 400, { error: { message: "max_tokens is too large" } }],
      ["credit balance を含む 500", 500, creditError],
    ])("%s では切り替えず、そのまま失敗する", async (_name, status, body) => {
      mockConfig.openaiApiKey = "o-key";
      const { urls, fn } = routedFetch({ body, status });
      setFetchForTesting(fn);

      await expect(createGenerateTextFn()("x")).rejects.toThrow(`LLM API request failed: ${status}`);
      expect(urls).toEqual(["https://api.anthropic.com/v1/messages"]);
    });

    it("OpenAI のキーが無ければ切り替えず、クレジット切れのエラーをそのまま返す", async () => {
      const { urls, fn } = routedFetch({ body: creditError, status: 400 });
      setFetchForTesting(fn);

      await expect(createGenerateTextFn()("x")).rejects.toThrow("credit balance");
      expect(urls).toEqual(["https://api.anthropic.com/v1/messages"]);
    });
  });

  it("埋め込み: gemini-embedding-001 の embedContent に taskType つきで送り、values を返す", async () => {
    mockConfig.geminiApiKey = "g-key";
    const { calls, fn } = fakeFetch({ embedding: { values: [0.1, 0.2] } });
    setFetchForTesting(fn);

    const values = await createEmbedTextFn()("本文", "RETRIEVAL_DOCUMENT");

    expect(values).toEqual([0.1, 0.2]);
    expect(calls[0].url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_EMBEDDING_MODEL}:embedContent`
    );
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      taskType: "RETRIEVAL_DOCUMENT",
      content: { role: "user", parts: [{ text: "本文" }] },
    });
  });

  it("埋め込み: Gemini のキーがなく他社のキーだけなら呼び出し時に throw する", async () => {
    mockConfig.openaiApiKey = "o-key";
    const embed = createEmbedTextFn();
    await expect(embed("x", "RETRIEVAL_QUERY")).rejects.toThrow("GEMINI_API_KEY is not set");
  });
});
