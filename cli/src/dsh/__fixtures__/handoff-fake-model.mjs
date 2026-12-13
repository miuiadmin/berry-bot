import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
const require = createRequire(process.argv[1]);
const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href);
export const name = 'dsh-handoff-offline-fake';
export const inject = ['llm'];
class Fake extends LlmAdapter {
  async listModels(provider) {
    return ['v1', 'v2'].map(id => ({ id, name: id, provider }));
  }
  async *stream(options) {
    options.signal?.throwIfAborted();
    const history = options.messages.map(message => ({
      role: message.role,
      text: message.content.filter(block => block.type === 'text').map(block => block.text),
    }));
    const user = history.filter(message => message.role === 'user');
    const latest = user.at(-1)?.text ?? [];
    if (user.some(message => message.text.includes('inflight-probe'))) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'uncommitted-inflight-delta' };
      writeFileSync('fake-inflight-marker', 'model started');
      await setTimeout(60_000, undefined, { signal: options.signal });
    }
    const first = user.some(message => message.text.includes('turn-one-probe'));
    const reply = history.some(message => message.role === 'assistant' && message.text.includes('fake:v1:first'));
    const suffix = latest.includes('turn-two-probe') ? `second:first=${first}:reply=${reply}` : 'first';
    const text = `fake:${options.model}:${suffix}`;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
export function apply(ctx) { ctx.llm.registerAdapter(['offline-fake'], new Fake()); }
