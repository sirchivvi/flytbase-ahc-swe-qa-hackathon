import { readFile } from 'node:fs/promises';

export interface LlmConfig {
  provider: 'gemini' | 'openai' | 'heuristic';
  model: string;
  apiKey?: string;
  baseUrl?: string;
}

export function detectLlmConfig(): LlmConfig {
  if (process.env.GEMINI_API_KEY) {
    return {
      provider: 'gemini',
      model: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
      apiKey: process.env.GEMINI_API_KEY,
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return {
      provider: 'openai',
      model: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),
    };
  }
  return { provider: 'heuristic', model: 'deterministic-local-oracle' };
}

export class LlmClient {
  readonly config: LlmConfig;

  constructor(config: LlmConfig = detectLlmConfig()) {
    this.config = config;
  }

  get isLiveLlm(): boolean {
    return this.config.provider !== 'heuristic';
  }

  async askJson<T>(prompt: string, imagePaths: string[] = []): Promise<T | null> {
    if (!this.isLiveLlm || !this.config.apiKey) return null;

    if (this.config.provider === 'gemini') {
      const parts: Array<Record<string, unknown>> = [{ text: prompt }];
      for (const p of imagePaths) {
        const b64 = (await readFile(p)).toString('base64');
        parts.push({ inline_data: { mime_type: 'image/png', data: b64 } });
      }
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.model}:generateContent?key=${this.config.apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
        }),
      });
      if (!res.ok) throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
      return text ? (JSON.parse(text) as T) : null;
    }

    const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
    for (const p of imagePaths) {
      const b64 = (await readFile(p)).toString('base64');
      content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } });
    }
    const res = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content }],
        temperature: 0.2,
      }),
    });
    if (!res.ok) throw new Error(`OpenAI API ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = json.choices?.[0]?.message?.content;
    return text ? (JSON.parse(text) as T) : null;
  }
}
