// SPDX-License-Identifier: MIT
// ADR-071 §contract: OpenRouterMutator — the OpenRouter-backed CodeGenerator.
// Tests mock global fetch (the module calls a hardcoded openrouter.ai URL, so a
// local server can't be substituted). Covers: success, unreachable→no-op,
// no-content→no-op, non-2xx-with-non-JSON-body→no-op, 2xx-with-non-JSON-body→no-op —
// the last two are the "never throw, always safe-no-op on failure" contract this
// candidate restores (previously: an uncaught res.json() SyntaxError killed the
// whole evolve() run on one transient HTTP error).

import { describe, it, expect, afterEach } from 'vitest';
import { OpenRouterMutator } from '../src/openrouter-mutator.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const input = { parentCode: 'export const x = 1;\n', surface: 'planner' as const, repoSummary: 'r', parentScore: 0.9, failedTraces: [] };

describe('OpenRouterMutator (ADR-071)', () => {
  it('returns the model content on success', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'export const x = 2;\n' } }] }), { status: 200 })) as typeof fetch;
    const out = await new OpenRouterMutator().generateMutation(input);
    expect(out.code).toBe('export const x = 2;\n');
    expect(out.summary).toContain('regenerated planner');
  });

  it('no-ops when the network is unreachable', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
    const out = await new OpenRouterMutator().generateMutation(input);
    expect(out.code).toBe(input.parentCode);
    expect(out.summary).toContain('unreachable');
  });

  it('no-ops on a malformed-but-valid-JSON response (no content)', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [] }), { status: 200 })) as typeof fetch;
    const out = await new OpenRouterMutator().generateMutation(input);
    expect(out.code).toBe(input.parentCode);
    expect(out.summary).toContain('no content');
  });

  it('never throws on a non-2xx response with a non-JSON (HTML error page) body — safe no-op', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async () =>
      new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } })) as typeof fetch;
    const out = await new OpenRouterMutator().generateMutation(input);
    expect(out.code).toBe(input.parentCode);
    expect(out.summary).toContain('HTTP 502');
  });

  it('never throws when a 2xx response body is not valid JSON — safe no-op', async () => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async () => new Response('not json at all', { status: 200 })) as typeof fetch;
    const out = await new OpenRouterMutator().generateMutation(input);
    expect(out.code).toBe(input.parentCode);
    expect(out.summary).toContain('malformed response');
  });
});
