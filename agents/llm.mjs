// JM CAPITAL AI - AI connection. Key comes from Railway env only. Never logged.
const URL = 'https://api.anthropic.com/v1/messages';
const CAP = Number(process.env.AI_DAILY_CALL_CAP || 200);
export const MODELS = {
  fast: process.env.AI_MODEL_FAST || 'claude-haiku-5-5',
  ceo: process.env.AI_MODEL_CEO || 'claude-sonnet-5-5',
};

let day = new Date().toISOString().slice(0, 10);
let calls = 0;
let tokensIn = 0;
let tokensOut = 0;

function rollDay() {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; calls = 0; tokensIn = 0; tokensOut = 0; }
}

export function usage() {
  rollDay();
  return { day, calls, cap: CAP, tokensIn, tokensOut };
}

export function isConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function parseJson(text) {
  const clean = String(text).replace(/```json|```/g, '').trim();
  try { return JSON.parse(clean); } catch {}
  const s = clean.indexOf('{');
  const e = clean.lastIndexOf('}');
  if (s >= 0 && e > s) { try { return JSON.parse(clean.slice(s, e + 1)); } catch {} }
  return null;
}

// Ask one agent to reason. Returns { status, data?, error?, needs? }.
export async function askAgent({ system, input, model = 'fast', maxTokens = 1200, timeoutMs = 30000 }) {
  if (!isConfigured()) return { status: 'not_configured', needs: 'ANTHROPIC_API_KEY' };
  rollDay();
  if (calls >= CAP) return { status: 'budget_exceeded', error: `daily cap of ${CAP} calls reached` };

  const body = JSON.stringify({
    model: MODELS[model] || model,
    max_tokens: maxTokens,
    system: `${system}\n\nRespond with ONE valid JSON object only. No markdown, no extra text. If data is missing, say so in the JSON instead of guessing.`,
    messages: [{ role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input) }],
  });

  let lastError = 'unknown error';
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      calls++;
      const res = await fetch(URL, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body,
      });
      if (!res.ok) {
        let detail = {};
        try { detail = await res.json(); } catch {}
        const apiError = detail?.error || detail;
        const message = typeof apiError?.message === 'string' ? apiError.message.slice(0, 240) : 'No provider message returned';
        const type = typeof apiError?.type === 'string' ? apiError.type : 'unknown_error';
        const param = typeof apiError?.param === 'string' ? apiError.param : null;
        const requestId = res.headers.get('request-id') || res.headers.get('x-request-id') || null;
        lastError = `Anthropic HTTP ${res.status} (${type}): ${message}`;
        if (res.status === 429 || res.status >= 500) continue; // retry transient failures only
        return { status: 'error', error: lastError, provider: 'anthropic', httpStatus: res.status, ...(param ? { param } : {}), ...(requestId ? { requestId } : {}) };
      }
      const json = await res.json();
      tokensIn += json.usage?.input_tokens || 0;
      tokensOut += json.usage?.output_tokens || 0;
      const text = (json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      const data = parseJson(text);
      if (!data) return { status: 'error', error: 'model did not return valid JSON' };
      return { status: 'ok', data };
    } catch (err) {
      lastError = err.name === 'AbortError' ? 'timed out' : 'network error';
    } finally {
      clearTimeout(timer);
    }
  }
  return { status: 'error', error: lastError };
}