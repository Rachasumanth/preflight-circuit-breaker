import { config } from '../core/config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmReply {
  content: string | null;
  reasoning?: string | null;
  tool_calls: NonNullable<ChatMessage['tool_calls']>;
}

export class LlmUnavailable extends Error {}
/** The model emitted a malformed tool call (provider rejected it). Recoverable by nudging and retrying. */
export class LlmToolFormat extends Error {}

export interface Llm {
  readonly model: string;
  chat(messages: ChatMessage[], tools: ToolSpec[]): Promise<LlmReply>;
}

/** OpenAI-compatible chat completions client (Groq by default). */
export class OpenAiCompatLlm implements Llm {
  readonly model = config.llmModel;
  async chat(messages: ChatMessage[], tools: ToolSpec[]): Promise<LlmReply> {
    if (!config.llmKey) throw new LlmUnavailable('LLM_API_KEY not configured');
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${config.llmBase}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llmKey}` },
        body: JSON.stringify({ model: this.model, messages, tools, tool_choice: 'auto', parallel_tool_calls: false, temperature: 0.2, max_completion_tokens: 1200, reasoning_effort: 'low' }),
        signal: AbortSignal.timeout(45_000),
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt === 0) {
          const wait = Math.min(8000, (Number(res.headers.get('retry-after')) || 2) * 1000);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        throw new LlmUnavailable(`LLM provider returned ${res.status}`);
      }
      const j = (await res.json()) as any;
      if (res.status === 400 && j?.error?.code === 'tool_use_failed') throw new LlmToolFormat(String(j.error.message ?? 'tool_use_failed'));
      if (!res.ok) throw new LlmUnavailable(`LLM error ${res.status}: ${JSON.stringify(j.error ?? j).slice(0, 200)}`);
      const m = j.choices?.[0]?.message ?? {};
      return { content: m.content ?? null, reasoning: m.reasoning ?? null, tool_calls: m.tool_calls ?? [] };
    }
    throw new LlmUnavailable('LLM retries exhausted');
  }
}
