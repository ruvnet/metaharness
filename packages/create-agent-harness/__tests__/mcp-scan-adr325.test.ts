// SPDX-License-Identifier: MIT
//
// ADR-325 / #286: the MCP scan is enabled by a *declared* surface (not a
// populated one), and unparseable or wrong-shape surface files fail closed with
// a HIGH `unparseable-mcp-config` finding. Split from mcp-scan.test.ts to keep
// both files under the 500-line limit.

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanMcp } from '../src/mcp-scan.js';

describe('ADR-325 — consistent MCP enablement and fail-closed parsing', () => {
  async function raw(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-scan-adr325-'));
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      // 'DIR' sentinel: create a directory at this path (EISDIR on read).
      if (content === 'DIR') await mkdir(full);
      else await writeFile(full, content, 'utf-8');
    }
    return dir;
  }
  const ids = (r: ReturnType<typeof scanMcp>) => r.findings.map((f) => f.id);
  const BAD = '{"mcpServers": {"a": {"command": "npx"},}}';

  describe('.mcp.json', () => {
    for (const [name, content] of [
      ['empty object {}', '{}'],
      ['empty mcpServers', '{"mcpServers":{}}'],
      ['populated', '{"mcpServers":{"a":{"command":"npx"}}}'],
    ] as const) {
      it(`should enable MCP and flag no-policy when .mcp.json is ${name}`, async () => {
        const r = scanMcp(await raw({ '.mcp.json': content }));
        expect(r.mcpEnabled).toBe(true);
        expect(ids(r)).toContain('no-policy');
        expect(ids(r)).not.toContain('unparseable-mcp-config');
        expect(r.worst).toBe('high');
      });
    }

    it('should enable MCP and emit HIGH unparseable-mcp-config naming .mcp.json when unparseable', async () => {
      const r = scanMcp(await raw({ '.mcp.json': BAD }));
      expect(r.mcpEnabled).toBe(true);
      const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
      expect(f?.severity).toBe('high');
      expect(`${f?.title} ${f?.detail}`).toContain('.mcp.json');
      expect(ids(r)).not.toContain('mcp-disabled');
      expect(r.worst).toBe('high');
    });
  });

  describe('.claude/settings.json', () => {
    it('should stay disabled when settings.json parses and has no mcpServers key', async () => {
      const r = scanMcp(await raw({ '.claude/settings.json': '{"permissions":{"allow":[],"deny":[]}}' }));
      expect(r.mcpEnabled).toBe(false);
      expect(ids(r)).toEqual(['mcp-disabled']);
    });

    it('should enable MCP when mcpServers is an empty object', async () => {
      const r = scanMcp(await raw({ '.claude/settings.json': '{"mcpServers":{}}' }));
      expect(r.mcpEnabled).toBe(true);
      expect(ids(r)).toContain('no-policy');
      expect(r.worst).toBe('high');
    });

    it('should enable MCP when mcpServers is populated', async () => {
      const r = scanMcp(await raw({ '.claude/settings.json': '{"mcpServers":{"a":{"command":"npx"}}}' }));
      expect(r.mcpEnabled).toBe(true);
      expect(ids(r)).toContain('no-policy');
    });

    it('should fail closed (enabled + HIGH unparseable-mcp-config) when unparseable', async () => {
      const r = scanMcp(await raw({ '.claude/settings.json': '{"permissions": {},}' }));
      expect(r.mcpEnabled).toBe(true);
      const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
      expect(f?.severity).toBe('high');
      expect(`${f?.title} ${f?.detail}`).toContain('.claude/settings.json');
      expect(r.worst).toBe('high');
    });
  });

  describe('.harness/mcp-policy.json unparseable', () => {
    it('should enable MCP, emit HIGH unparseable-mcp-config, and skip no-policy and field-level findings', async () => {
      const r = scanMcp(await raw({ '.harness/mcp-policy.json': '{"defaultDeny": true,' }));
      expect(r.mcpEnabled).toBe(true);
      const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
      expect(f?.severity).toBe('high');
      expect(`${f?.title} ${f?.detail}`).toContain('.harness/mcp-policy.json');
      expect(ids(r)).not.toContain('no-policy');
      expect(ids(r)).not.toContain('no-default-deny');
      expect(ids(r)).not.toContain('no-audit-log');
      expect(r.worst).toBe('high');
    });
  });

  describe('non-object JSON in a surface file is unparseable, never a silent pass (ADR-325 review)', () => {
    // A surface file that parses to a non-object (null, 0, false, a string,
    // an array) carries no governance we can read. It must produce the HIGH
    // unparseable-mcp-config finding, not a falsy-policy silent pass.
    for (const value of ['null', '0', 'false', '[]', '"x"']) {
      it(`policy file containing ${value} emits HIGH unparseable-mcp-config and no field findings`, async () => {
        const r = scanMcp(await raw({ '.harness/mcp-policy.json': value }));
        expect(r.mcpEnabled).toBe(true);
        const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
        expect(f?.severity).toBe('high');
        expect(`${f?.title} ${f?.detail}`).toContain('.harness/mcp-policy.json');
        expect(ids(r)).not.toContain('no-default-deny');
        expect(ids(r)).not.toContain('no-policy');
        expect(r.worst).toBe('high');
      });
    }

    for (const value of ['null', '[]']) {
      it(`.mcp.json containing ${value} emits HIGH unparseable-mcp-config`, async () => {
        const r = scanMcp(await raw({ '.mcp.json': value }));
        expect(r.mcpEnabled).toBe(true);
        expect(r.findings.find((x) => x.id === 'unparseable-mcp-config')?.severity).toBe('high');
        expect(r.worst).toBe('high');
      });

      it(`settings.json containing ${value} fails closed: MCP enabled + HIGH unparseable-mcp-config (absence of mcpServers is unprovable)`, async () => {
        const r = scanMcp(await raw({ '.claude/settings.json': value }));
        expect(r.mcpEnabled).toBe(true);
        expect(ids(r)).not.toContain('mcp-disabled');
        const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
        expect(f?.severity).toBe('high');
        expect(`${f?.title} ${f?.detail}`).toContain('.claude/settings.json');
        expect(r.worst).toBe('high');
      });
    }

    it('settings.json with a non-array permissions.allow emits HIGH unparseable-mcp-config (no crash, no silent pass)', async () => {
      const r = scanMcp(await raw({ '.claude/settings.json': '{"mcpServers":{},"permissions":{"allow":{"a":1}}}' }));
      expect(r.mcpEnabled).toBe(true);
      const f = r.findings.find((x) => x.id === 'unparseable-mcp-config');
      expect(f?.severity).toBe('high');
      expect(`${f?.title} ${f?.detail}`).toContain('.claude/settings.json');
    });

    // A dangling symlink is a declared surface entry whose target is missing.
    // existsSync() follows the link and returns false, which used to read as
    // "no MCP" (fail open). Presence must be checked without following links.
    it('a dangling .mcp.json symlink is present: enabled + HIGH unparseable-mcp-config', async () => {
      const dir = await raw({});
      await symlink(join(dir, 'missing-target.json'), join(dir, '.mcp.json'));
      const r = scanMcp(dir);
      expect(r.mcpEnabled).toBe(true);
      expect(ids(r)).not.toContain('mcp-disabled');
      expect(r.findings.find((x) => x.id === 'unparseable-mcp-config')?.severity).toBe('high');
      expect(r.worst).toBe('high');
    });

    it('a dangling .claude/settings.json symlink fails closed: enabled + HIGH unparseable-mcp-config', async () => {
      const dir = await raw({ '.claude/x': '' });
      await symlink(join(dir, 'missing-target.json'), join(dir, '.claude', 'settings.json'));
      const r = scanMcp(dir);
      expect(r.mcpEnabled).toBe(true);
      expect(r.findings.find((x) => x.id === 'unparseable-mcp-config')?.severity).toBe('high');
    });

    it('.mcp.json that is a directory is treated as present-but-unreadable: enabled + HIGH unparseable-mcp-config', async () => {
      const r = scanMcp(await raw({ '.mcp.json': 'DIR' }));
      expect(r.mcpEnabled).toBe(true);
      expect(r.findings.find((x) => x.id === 'unparseable-mcp-config')?.severity).toBe('high');
      expect(r.worst).toBe('high');
    });
  });

  describe('symmetry (#286)', () => {
    it('should give the same mcpEnabled and no-policy verdict for an empty surface in .mcp.json and settings.json', async () => {
      const a = scanMcp(await raw({ '.mcp.json': '{"mcpServers":{}}' }));
      const b = scanMcp(await raw({ '.claude/settings.json': '{"mcpServers":{}}' }));
      expect(a.mcpEnabled).toBe(b.mcpEnabled);
      expect(ids(a).includes('no-policy')).toBe(ids(b).includes('no-policy'));
      expect(ids(a).sort()).toEqual(ids(b).sort());
    });
  });

  it('should report mcp-disabled (info, not enabled) when there is no MCP surface at all', async () => {
    const r = scanMcp(await raw({ 'package.json': '{"name":"x"}' }));
    expect(r.mcpEnabled).toBe(false);
    expect(ids(r)).toEqual(['mcp-disabled']);
    expect(r.worst).toBe('info');
  });

  it('should treat unparseable package.json as non-fatal and not an MCP surface', async () => {
    const r = scanMcp(await raw({ 'package.json': '{oops' }));
    expect(r.mcpEnabled).toBe(false);
  });
});
