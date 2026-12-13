export type AIProvider = "groq" | "ollama" | "rules";

export interface AIResponse {
  text: string;
  provider: AIProvider;
  model?: string;
}

const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

export function getGroqModel(): string {
  return process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
}

export async function detectProvider(): Promise<AIProvider> {
  if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== "your_groq_api_key_here") return "groq";
  try {
    const res = await fetch(`${process.env.OLLAMA_URL || "http://localhost:11434"}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return "ollama";
  } catch {}
  return "rules";
}

/** Turns a raw provider error into a short, human-readable reason (shown to the user when we fall back to rules). */
export function describeAIError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/401|Invalid GROQ_API_KEY|invalid_api_key/i.test(msg)) return "the API key is invalid";
  if (/404|does not exist|model_not_found/i.test(msg)) return "the selected AI model is not available, check GROQ_MODEL";
  if (/429|rate limit|rate_limit/i.test(msg)) return "the AI rate limit or daily quota was reached";
  if (/5\d\d/.test(msg) && /Groq|Ollama/i.test(msg)) return "the AI server is down";
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|aborted/i.test(msg)) return "could not connect to the AI server (check your internet connection)";
  if (/empty response/i.test(msg)) return "the AI returned an empty response";
  return "the AI service is unavailable right now";
}

export async function callAI(prompt: string, systemPrompt?: string): Promise<AIResponse> {
  const provider = await detectProvider();

  if (provider === "groq") {
    const model = getGroqModel();
    const body: Record<string, unknown> = {
      model,
      messages: [
        ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
        { role: "user", content: prompt },
      ],
      // reasoning models spend part of the budget on "thinking", so keep this generous
      max_tokens: 4096,
      temperature: 0.1,
    };
    // reasoning_effort is only valid for the gpt-oss family
    if (/gpt-oss/i.test(model)) body.reasoning_effort = "low";

    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data?.error?.message || JSON.stringify(data);
      if (res.status === 401) throw new Error(`Invalid GROQ_API_KEY: ${detail}`);
      throw new Error(`Groq API error ${res.status}: ${detail}`);
    }
    const text = (data?.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    if (!text) throw new Error("Groq API returned empty response.");
    return { text, provider: "groq", model };
  }

  if (provider === "ollama") {
    const model = process.env.OLLAMA_MODEL || "llama3.3";
    const res = await fetch(`${process.env.OLLAMA_URL || "http://localhost:11434"}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt, stream: false }),
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json();
    if (!res.ok || !data?.response) {
      throw new Error(`Ollama API error ${res.status}: ${JSON.stringify(data)}`);
    }
    return { text: String(data.response).replace(/<think>[\s\S]*?<\/think>/gi, "").trim(), provider: "ollama", model };
  }

  return { text: "", provider: "rules" };
}
