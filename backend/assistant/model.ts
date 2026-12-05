import { GoogleGenAI } from '@google/genai';

// ---------------------------------------------------------------------------
// The assistant talks to a `ChatModel`, not to Gemini directly, so the chat
// loop and the tools can be tested with a scripted fake. `GeminiModel` is the
// real thing.
// ---------------------------------------------------------------------------

export interface ToolDecl {
  name: string;
  description: string;
  /** JSON schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall { name: string; args: Record<string, unknown> }

export type Msg =
  | { role: 'user'; text: string }
  | { role: 'model'; text?: string; calls?: ToolCall[]; /** provider-specific content, replayed as is (keeps thought signatures) */ raw?: unknown }
  | { role: 'tool'; results: { name: string; output: unknown }[] };

export interface ModelTurn { text: string; calls: ToolCall[]; raw?: unknown }

export interface ChatModel {
  step(input: { system: string; messages: Msg[]; tools: ToolDecl[]; signal?: AbortSignal }): Promise<ModelTurn>;
}

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/** The .env placeholder is not a key (a placeholder Roboflow key once caused an endless retry loop). */
export function isRealKey(v: string | undefined): v is string {
  const k = (v ?? '').trim();
  return k.length >= 20 && !/your_|_here|changeme|placeholder/i.test(k);
}

/** Builds the Gemini model from the environment, or null when no real key is set (the assistant then reports itself unavailable). */
export function makeAssistantModel(env: NodeJS.ProcessEnv = process.env): ChatModel | null {
  if (!isRealKey(env.GEMINI_API_KEY)) return null;
  return new GeminiModel(env.GEMINI_API_KEY!.trim(), env.ASSISTANT_MODEL?.trim() || DEFAULT_MODEL);
}

export class GeminiModel implements ChatModel {
  private ai: GoogleGenAI;
  constructor(apiKey: string, private model: string = DEFAULT_MODEL) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async step({ system, messages, tools, signal }: Parameters<ChatModel['step']>[0]): Promise<ModelTurn> {
    const contents = messages.map((m) => {
      if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
      if (m.role === 'tool') {
        return { role: 'user', parts: m.results.map((r) => ({ functionResponse: { name: r.name, response: { output: r.output } } })) };
      }
      if (m.raw) return m.raw as any;
      const parts: any[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.calls ?? []) parts.push({ functionCall: { name: c.name, args: c.args } });
      return { role: 'model', parts };
    });

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents,
      config: {
        systemInstruction: system,
        temperature: 0.3,
        maxOutputTokens: 1200,
        abortSignal: signal,
        tools: tools.length ? [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] : undefined,
      },
    });

    const calls: ToolCall[] = (response.functionCalls ?? []).map((c) => ({ name: c.name ?? '', args: (c.args ?? {}) as Record<string, unknown> }));
    // `response.text` warns when the reply holds function calls; read text parts directly
    const parts = response.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((p) => (typeof p.text === 'string' && !p.thought ? p.text : '')).join('').trim();
    return { text, calls, raw: response.candidates?.[0]?.content };
  }
}
