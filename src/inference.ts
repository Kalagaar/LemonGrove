import type { Kind, Measurement } from './performance.ts';

const prompts = {
  synthetic: 'Reply with the single word OK.',
  benchmark: 'List the integers from 1 to 50 in order, separated by spaces. Output only the numbers.',
};

export class InferenceError extends Error {}

/** Fixed workloads. No user prompts, conversation history or response text are recorded. */
export async function infer(url: string, key: string | undefined, model: string, kind: Kind, signal: AbortSignal): Promise<Measurement> {
  const started = performance.now();
  const response = await fetch(url + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompts[kind] }],
      temperature: 0, stream: true, stream_options: { include_usage: true }, max_tokens: kind === 'benchmark' ? 64 : 16 }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new InferenceError('HTTP ' + response.status);
  }
  const decoder = new TextDecoder();
  let bytes = 0, buffer = '', ttft: number | null = null, tokens: number | null = null, finished = false, done = false;
  function line(raw: string) {
    if (!raw.startsWith('data:')) return;
    const data = raw.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    if (!data) return;
    const part = JSON.parse(data);
    if (part.error) throw new InferenceError('Stream error');
    const choice = part.choices?.[0];
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content.trim()) ttft ??= performance.now() - started;
    if (choice?.finish_reason) {
      if (!['stop', 'length'].includes(choice.finish_reason)) throw new InferenceError('Unexpected finish reason');
      finished = true;
    }
    const count = part.usage?.completion_tokens;
    if (Number.isSafeInteger(count) && count > 0) tokens = count;
  }
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 262144) throw new InferenceError('Response too large');
    const lines = (buffer + decoder.decode(chunk, { stream: true })).split('\n');
    buffer = lines.pop()!;
    for (const raw of lines) line(raw);
    if (done) break;
  }
  if (!done) line(buffer + decoder.decode());
  if (!done || !finished || ttft === null) throw new InferenceError('Empty or incomplete stream');
  return { duration: performance.now() - started, ttft, tokens };
}
