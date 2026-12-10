// JM CAPITAL AI - provider-neutral AI connection. Secrets are read only from Railway env and never logged.
const CAP = Number(process.env.AI_DAILY_CALL_CAP || 200);
const PROVIDER = String(process.env.AI_PROVIDER || "openai").toLowerCase();
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export const MODELS = {
  fast: process.env.AI_MODEL_FAST || (PROVIDER === "anthropic" ? "claude-haiku-5-5" : "gpt-5.4-mini"),
  ceo: process.env.AI_MODEL_CEO || (PROVIDER === "anthropic" ? "claude-sonnet-5-5" : "gpt-5.5"),
};

let day = new Date().toISOString().slice(0, 10);
let calls = 0;
let tokensIn = 0;
let tokensOut = 0;

function rollDay() {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; calls = 0; tokensIn = 0; tokensOut = 0; }
}

function activeProvider() {
  if (PROVIDER === "anthropic") return process.env.ANTHROPIC_API_KEY ? "anthropic" : null;
  if (PROVIDER === "openai") return process.env.OPENAI_API_KEY ? "openai" : null;
  // "auto" prefers OpenAI, then Anthropic. A failed paid request is not retried against another vendor.
  if (PROVIDER === "auto") return process.env.OPENAI_API_KEY ? "openai" : process.env.ANTHROPIC_API_KEY ? "anthropic" : null;
  return null;
}

export function usage() {
  rollDay();
  return { day, calls, cap: CAP, tokensIn, tokensOut, provider: activeProvider() || PROVIDER };
}

export function isConfigured() { return Boolean(activeProvider()); }
export function configuredProvider() { return activeProvider(); }
export function requiredApiKeyName() { return activeProvider() === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"; }

function parseJson(text) {
  const clean = String(text).replace(/```json|```/g, "").trim();
  try { return JSON.parse(clean); } catch {}
  const s = clean.indexOf("{");
  const e = clean.lastIndexOf("}");
  if (s >= 0 && e > s) { try { return JSON.parse(clean.slice(s, e + 1)); } catch {} }
  return null;
}

async function callOpenAI({ system, input, model, maxTokens, signal }) {
  const res = await fetch(OPENAI_URL, {
    method: "POST", signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: MODELS[model] || model,
      messages: [
        { role: "system", content: `${system}\n\nRespond with ONE valid JSON object only. No markdown, no extra text. If data is missing, say so in the JSON instead of guessing.` },
        { role: "user", content: typeof input === "string" ? input : JSON.stringify(input) },
      ],
      response_format: { type: "json_object" },
      max_completion_tokens: maxTokens,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = typeof json?.error?.message === "string" ? json.error.message.slice(0, 240) : "No provider message returned";
    return { status: "error", error: `OpenAI HTTP ${res.status}: ${message}`, provider: "openai", httpStatus: res.status };
  }
  const choice = json.choices?.[0];
  const text = choice?.message?.content || "";
  tokensIn += json.usage?.prompt_tokens || 0;
  tokensOut += json.usage?.completion_tokens || 0;
  if (choice?.finish_reason === "length") return { status: "error", error: "OpenAI response reached its output limit before completing JSON", provider: "openai" };
  const data = parseJson(text);
  return data ? { status: "ok", data, provider: "openai" } : { status: "error", error: "OpenAI model did not return valid JSON", provider: "openai" };
}

async function callAnthropic({ system, input, model, maxTokens, signal }) {
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST", signal,
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODELS[model] || model, max_tokens: maxTokens,
      system: `${system}\n\nRespond with ONE valid JSON object only. No markdown, no extra text. If data is missing, say so in the JSON instead of guessing.`,
      messages: [{ role: "user", content: typeof input === "string" ? input : JSON.stringify(input) }],
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const apiError = json?.error || json;
    const message = typeof apiError?.message === "string" ? apiError.message.slice(0, 240) : "No provider message returned";
    return { status: "error", error: `Anthropic HTTP ${res.status} (${apiError?.type || "unknown_error"}): ${message}`, provider: "anthropic", httpStatus: res.status };
  }
  tokensIn += json.usage?.input_tokens || 0;
  tokensOut += json.usage?.output_tokens || 0;
  const text = (json.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const data = parseJson(text);
  return data ? { status: "ok", data, provider: "anthropic" } : { status: "error", error: "Anthropic model did not return valid JSON", provider: "anthropic" };
}

// Ask one agent to reason. Provider errors fail closed; no trading decision is inferred from an unavailable model.
export async function askAgent({ system, input, model = "fast", maxTokens = 1200, timeoutMs = 30000 }) {
  const provider = activeProvider();
  if (!provider) return { status: "not_configured", needs: PROVIDER === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY", provider: PROVIDER };
  rollDay();
  if (calls >= CAP) return { status: "budget_exceeded", error: `daily cap of ${CAP} calls reached`, provider };
  let lastError = "unknown error";
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      calls++;
      const result = provider === "openai"
        ? await callOpenAI({ system, input, model, maxTokens, signal: ctrl.signal })
        : await callAnthropic({ system, input, model, maxTokens, signal: ctrl.signal });
      if (result.status === "ok" || (result.httpStatus !== 429 && result.httpStatus < 500)) return result;
      lastError = result.error || "temporary provider error";
    } catch (err) {
      lastError = err.name === "AbortError" ? "timed out" : "network error";
    } finally { clearTimeout(timer); }
  }
  return { status: "error", error: lastError, provider };
}
