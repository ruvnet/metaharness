// SPDX-License-Identifier: MIT
//
// ADR-027 cross-surface parity test — the test ADR-027 §2's 2026-06-15 status
// correction names as "tracked as an open follow-up; until it exists, no
// byte-parity guard is claimed." `find . -iname "*parity*"` returns no test
// file anywhere in the repo; this closes that self-admitted gap for the one
// concrete invariant all three host-config codegen surfaces already document
// as mutually binding in their own source comments (host-hermes's yamlKey(),
// host-config.ts's yamlKey() "kept in lockstep with @metaharness/host-hermes's
// yamlKey()", and scaffold.ts's yamlKey() "must stay byte-for-byte in parity
// with that file per ADR-027, so the same fix is duplicated here rather than
// shared via import").
//
// Each surface is otherwise independently and adequately tested in isolation
// (e.g. apps/web-ui/src/generator/__tests__/scaffold.test.ts's own "hermes
// escapes a harness name containing YAML-significant characters" case). None
// of those tests assert the surfaces agree WITH EACH OTHER on the same input
// — a regression in one copy without the other two would pass every existing
// suite. This test exists so that cross-surface drift fails CI the moment it
// happens, instead of being independently rediscovered per-surface weeks
// apart (the exact pattern behind PR #188 → #570 → #211 → #224 → #546, each a
// near-identical diff shape landing in a different file on its own schedule).
//
// Scope: deliberately narrow to the `hermes` host's `agent.personalities.<key>:`
// YAML-mapping-key line, the one invariant all three surfaces already name as
// shared. Generalizing to every host/primitive (hooks, hostConfig TOML, etc.)
// is intentionally left as a follow-up — see the 2026-12-24 Dream Cycle issue.

import { describe, expect, it } from 'vitest';
import { cliConfigYaml } from '../packages/host-hermes/src/index.js';
import { hostConfigFiles } from '../packages/create-agent-harness/src/host-config.js';
import { buildScaffold } from '../apps/web-ui/src/generator/scaffold.js';
import { DEFAULT_PRIMITIVES, SAFE_MCP_POLICY, DEFAULT_MODELS, DEFAULT_DARWIN } from '../apps/web-ui/src/generator/types.js';
import type { HarnessConfig } from '../apps/web-ui/src/generator/types.js';

const webUiBase: HarnessConfig = {
  name: 'placeholder',
  description: 'placeholder',
  hosts: ['hermes'],
  template: 'minimal',
  memory: 'agentdb',
  routing: 'single-tier',
  marketplace: 'powered-by',
  models: DEFAULT_MODELS,
  darwin: DEFAULT_DARWIN,
  agents: [],
  skills: [],
  commands: [],
  primitives: DEFAULT_PRIMITIVES,
  mcpPolicy: SAFE_MCP_POLICY,
};

/** Extract the `    <key>: <value>` personality line from a rendered cli-config.yaml. */
function personalityLine(yaml: string): string {
  const m = yaml.match(/^ {4}(.+)$/m);
  if (!m) throw new Error(`no personality line found in:\n${yaml}`);
  return m[1];
}

// One fixed, deterministic adversarial corpus — not random fuzzing, so the
// test stays reproducible and reviewable. Each string exercises a distinct
// documented hazard: a YAML 1.1 reserved bare scalar (would be mistyped as
// bool/null/int if left unquoted), YAML-key-significant punctuation, and a
// raw embedded newline (the ADR's own named "previously corrupted the
// emitted YAML" case).
const ADVERSARIAL_NAMES = [
  'legal-redline', // control: ordinary safe identifier, must stay bare
  'true', // YAML 1.1 reserved bare scalar
  '123', // YAML 1.1 reserved bare scalar (int)
  'off', // YAML 1.1 reserved bare scalar
  'evil: name', // YAML mapping-key-significant colon
  'evil#name', // YAML comment-significant hash (identifier regex already rejects '#', sanity-checked below)
  'evil\nname', // raw newline — must not escape onto a second line
];

describe('ADR-027 host-config cross-surface parity (hermes, yamlKey mapping-key position)', () => {
  for (const name of ADVERSARIAL_NAMES) {
    it(`host-hermes adapter, CLI host-config.ts, and web-UI scaffold.ts agree on the personality key for name=${JSON.stringify(name)}`, () => {
      const fromAdapter = personalityLine(cliConfigYaml({ name, description: 'd' }));

      const fromCli = personalityLine(
        hostConfigFiles('hermes', { name, description: 'd', mcp: 'off' }).find((f) => f.path === 'cli-config.yaml')!.content,
      );

      const fromWebUi = personalityLine(
        buildScaffold({ ...webUiBase, name, description: 'd' }).find((f) => f.path === 'cli-config.yaml')!.content,
      );

      expect(fromCli, 'CLI mirror must match the canonical host-hermes adapter').toBe(fromAdapter);
      expect(fromWebUi, 'web-UI mirror must match the canonical host-hermes adapter').toBe(fromAdapter);
    });
  }

  it('sanity: the adversarial corpus actually exercises both the bare and quoted branches', () => {
    const rendered = ADVERSARIAL_NAMES.map((name) => personalityLine(cliConfigYaml({ name, description: 'd' })));
    expect(rendered.some((line) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*:/.test(line)), 'at least one name must stay bare').toBe(true);
    expect(rendered.some((line) => line.startsWith('"')), 'at least one name must be quoted').toBe(true);
  });
});
