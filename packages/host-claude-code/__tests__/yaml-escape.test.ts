// SPDX-License-Identifier: MIT
//
// Dream Cycle 2026-12-09 (host-adapters): `yamlStr` previously hand-rolled
// its escaping (`\\`, `"`, CR/LF only), leaving every other C0 control byte
// (0x00-0x08, 0x0B-0x0C, 0x0E-0x1F) in a name to pass through unescaped into
// the emitted double-quoted YAML scalar — a live divergence from the three
// other JSON.stringify-based siblings (host-hermes, create-agent-harness's
// host-config.ts, apps/web-ui's scaffold.ts). This battery proves the fixed
// `yamlStr`/`yamlKey` are safe against a fixed set of adversarial names, via
// a real round-trip rather than a regex guess: JSON string syntax is a valid
// subset of YAML double-quoted scalar syntax (same reasoning host-hermes's
// `yamlStr` comment gives), so `JSON.parse` on the emitted scalar is a
// dependency-free stand-in for a full YAML parse here.

import { describe, it, expect } from 'vitest';
import { yamlStr, yamlKey, agentMarkdown } from '../src/index.js';

const C0_CONTROLS = ['\x00', '\x01', '\x07', '\x0b', '\x0c', '\x1b', '\x1f'];

const ADVERSARIAL_STRINGS: Array<{ label: string; value: string }> = [
  ...C0_CONTROLS.map((c, i) => ({ label: `C0 control 0x${c.codePointAt(0)!.toString(16).padStart(2, '0')}`, value: `name${c}x` })),
  { label: 'zero-width space (U+200B)', value: 'name​x' },
  { label: 'backslash', value: 'a\\b' },
  { label: 'double quote', value: 'a"b' },
  { label: 'backslash + quote', value: 'a\\"b' },
  { label: 'CR', value: 'a\rb' },
  { label: 'LF', value: 'a\nb' },
  { label: 'CRLF', value: 'a\r\nb' },
  { label: 'YAML mapping-looking value', value: 'a: b' },
  { label: 'YAML comment-looking value', value: 'a #b' },
  { label: 'YAML document marker', value: '---' },
  { label: 'empty string', value: '' },
];

const RESERVED_BARE = ['true', 'false', 'null', '~', 'yes', 'no', 'on', 'off', '123', '-1', '1.5'];
const SAFE_IDENTIFIERS = ['reviewer', 'code-review', 'my_agent.v2'];

describe('@metaharness/host-claude-code yaml escaping (Dream Cycle 2026-12-09)', () => {
  describe('yamlStr', () => {
    for (const { label, value } of ADVERSARIAL_STRINGS) {
      it(`round-trips "${label}" through JSON.parse with no data loss`, () => {
        const escaped = yamlStr(value);
        const expected = value.replace(/[\r\n]+/g, ' ');
        expect(JSON.parse(escaped)).toBe(expected);
      });
    }

    for (const c of C0_CONTROLS) {
      it(`escapes C0 control 0x${c.codePointAt(0)!.toString(16).padStart(2, '0')} (no raw control byte survives)`, () => {
        const escaped = yamlStr(`name${c}x`);
        // eslint-disable-next-line no-control-regex
        expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(escaped)).toBe(false);
      });
    }
  });

  describe('yamlKey', () => {
    for (const id of SAFE_IDENTIFIERS) {
      it(`leaves safe identifier "${id}" bare`, () => {
        expect(yamlKey(id)).toBe(id);
      });
    }

    for (const bare of RESERVED_BARE) {
      it(`quotes YAML-reserved-bare-looking key "${bare}"`, () => {
        const out = yamlKey(bare);
        expect(out).not.toBe(bare);
        expect(JSON.parse(out)).toBe(bare);
      });
    }

    for (const { label, value } of ADVERSARIAL_STRINGS) {
      if (value === '') continue; // empty string is not a safe-identifier shape either way; covered by yamlStr above
      it(`quotes and safely round-trips key "${label}"`, () => {
        const out = yamlKey(value);
        const expected = value.replace(/[\r\n]+/g, ' ');
        expect(JSON.parse(out)).toBe(expected);
      });
    }
  });

  // Adversarial-critic finding (same night): `agentMarkdown`'s `description:`
  // field hand-rolled the identical incomplete escaping in this same file,
  // independently of `yamlStr` — fixed alongside it; same battery applies.
  describe('agentMarkdown description field', () => {
    for (const c of C0_CONTROLS) {
      it(`escapes C0 control 0x${c.codePointAt(0)!.toString(16).padStart(2, '0')} in the YAML frontmatter (no raw control byte survives there)`, () => {
        const md = agentMarkdown({ name: 'reviewer', systemPrompt: `hello${c}world` });
        // Only the frontmatter (between the two `---` delimiters) is parsed
        // as YAML — the raw systemPrompt is also echoed verbatim into the
        // markdown body below it, which is correct/intentional (plain
        // prompt text, not YAML), so the assertion is scoped to frontmatter.
        const frontmatter = md.slice(0, md.indexOf('\n---\n', 4));
        // eslint-disable-next-line no-control-regex
        expect(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(frontmatter)).toBe(false);
      });
    }

    it('still produces valid, parseable quoted frontmatter for an adversarial systemPrompt', () => {
      const md = agentMarkdown({ name: 'reviewer', systemPrompt: 'Review "carefully"\x01\nalways' });
      const descLine = md.split('\n').find(l => l.startsWith('description: '))!;
      const quoted = descLine.slice('description: '.length);
      expect(() => JSON.parse(quoted)).not.toThrow();
    });
  });
});
