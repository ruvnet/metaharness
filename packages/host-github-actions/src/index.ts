// SPDX-License-Identifier: MIT
//
// @metaharness/host-github-actions — GitHub Actions host adapter. The 9th host,
// per ADR-033.
//
// GitHub Actions is "different in kind" from the eight interactive hosts:
// there's no human at the keyboard. Execution is triggered by a webhook
// (push, PR, issue comment, schedule); the operator is the runner; the
// harness must complete a task autonomously, emit structured output, and
// exit cleanly.
//
// What the adapter emits (ADR-033 §Decision):
//   - .github/workflows/<name>.yml   — the default trigger workflow
//   - .github/actions/<name>/action.yml — a composite action manifest the
//     workflow calls, so the harness logic is reusable across workflows
//   - install.md — wiring + permissions runbook
//
// Default-deny posture (ADR-022) is preserved but the ENFORCEMENT MECHANISM
// shifts from the in-process mcp-policy.json gate to the workflow's own
// `permissions:` block — least-privilege GITHUB_TOKEN scopes. The adapter
// emits `permissions:` as read-all + only the writes the policy's allow
// list implies, and a comment pointing at Environment protection rules for
// production-touching jobs.

import type { HostAdapter, HarnessSpec } from '@metaharness/kernel';

export const HOST_NAME = 'github-actions' as const;

/** Slugify a harness name into a safe workflow/action identifier. */
export function ghaSlug(name: string): string {
  return (name || 'harness')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'harness';
}

/**
 * Escape a string for interpolation inside a *double-quoted* bash string in
 * a generated `run:` line. `spec.name` (`HarnessSpec.name` in
 * `@metaharness/kernel`) is unconstrained at the type level — this adapter
 * has no name-format gate of its own, and is reachable directly (bypassing
 * the CLI/web-UI's kebab-case `validateHarnessName` check) by any caller
 * that builds a `HarnessSpec` and invokes `adapter.generateConfig` itself.
 * Only `\`, `"`, `` ` ``, and `$` are special inside bash double quotes;
 * newlines are stripped too since they'd otherwise inject a new line into
 * the surrounding `.join('\n')` YAML block.
 */
export function shellDq(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').replace(/[\\"$`]/g, '\\$&');
}

/**
 * Strip newlines from a string destined for a YAML `#`-comment line. A
 * literal `#` or `:` inside the value is harmless there (the whole line is
 * already a comment) but a newline lets the value "escape" onto new lines.
 */
export function yamlCommentSafe(s: string): string {
  return s.replace(/[\r\n]+/g, ' ');
}

/**
 * Map the harness permission policy onto a GitHub `permissions:` block.
 * Default-deny → start from `contents: read` and grant only what the
 * allow-list implies. We map a small, auditable set of allow tokens to
 * GitHub permission scopes; anything unmapped stays denied (omitted).
 */
export function permissionsBlock(spec: HarnessSpec): Record<string, string> {
  const allow = spec.permissions?.allow ?? [];
  const perms: Record<string, string> = { contents: 'read' };
  const has = (re: RegExp) => allow.some((a) => re.test(a));
  // PR / branch writes
  if (has(/pull[-_]?request|create[-_]?pr|push[-_]?branch|contents:write/i)) perms.contents = 'write';
  if (has(/pull[-_]?request|create[-_]?pr|pr[-_]?comment/i)) perms['pull-requests'] = 'write';
  if (has(/issue|label|triage/i)) perms.issues = 'write';
  if (has(/checks|status/i)) perms.checks = 'write';
  return perms;
}

/**
 * Loosely validate a 5-field cron expression (the shape GitHub Actions'
 * `schedule:` trigger requires). We don't fully validate field ranges — just
 * enough to avoid emitting an obviously-non-cron `heartbeat.cadence` value
 * (e.g. "every 5 minutes") as a real trigger, which GHA would reject at
 * workflow-parse time.
 */
export function looksLikeCron(s: string): boolean {
  return /^\S+ \S+ \S+ \S+ \S+$/.test(s.trim());
}

/**
 * Build the trigger workflow YAML (.github/workflows/<name>.yml).
 * Triggers default to manual dispatch + issue-comment (the safest pair);
 * the comment notes how to add push / PR / schedule triggers.
 */
export function workflowYaml(spec: HarnessSpec): string {
  const slug = ghaSlug(spec.name);
  const perms = permissionsBlock(spec);
  const permLines = Object.entries(perms).map(([k, v]) => `  ${k}: ${v}`);
  const cadence = spec.autonomous?.heartbeat?.cadence;
  const cronCadence = cadence && looksLikeCron(cadence) ? cadence.trim() : undefined;
  // ADR-246 §2.2: `heartbeat.instruction` is a required sibling of a real
  // `cadence` (kernel-js types.ts: `heartbeat?: { cadence: string;
  // instruction: string }`) but was previously never read here — the cron
  // trigger fired with no instruction reaching the harness, which on a
  // schedule event (no comment body) otherwise resolves `task` to the bare
  // literal `github.event_name` ("schedule"). Projected as an env var (not
  // interpolated into a GHA expression) so an adversarial instruction string
  // can't escape the YAML value the same way gateCommand/step-name already
  // guard against — JSON.stringify closes it exactly like those sites.
  const instruction = spec.autonomous?.heartbeat?.instruction;
  const scheduledInstruction = cronCadence && instruction ? instruction : undefined;
  return [
    `# GitHub Actions harness: ${yamlCommentSafe(spec.name)}`,
    spec.description ? `# ${yamlCommentSafe(spec.description)}` : '# Autonomous agent harness — runs on the GitHub Actions runner.',
    '#',
    '# Generated by metaharness (host: github-actions, ADR-033). Edit the',
    '# triggers below to fit your workflow. Default: manual + issue-comment',
    `# (the safest pair). Uncomment push / pull_request${cronCadence ? '' : ' / schedule'} as needed.`,
    `name: ${slug}`,
    '',
    'on:',
    '  workflow_dispatch: {}',
    '  issue_comment:',
    '    types: [created]',
    '  # push:',
    '  #   branches: [main]',
    '  # pull_request: {}',
    ...(cronCadence
      ? [
          // ADR-246 §2.2: real projection of `autonomous.heartbeat.cadence`
          // onto GHA's native schedule trigger (JSON.stringify — same safe
          // double-quoted-scalar pattern as the step name below — cadence is
          // caller-controlled and must not break YAML on a stray quote).
          '  schedule:',
          `    - cron: ${JSON.stringify(cronCadence)}`,
        ]
      : [
          '  # schedule:',
          "  #   - cron: '0 9 * * 1'",
        ]),
    '',
    '# ADR-022 default-deny: start from contents:read; grant only what the',
    '# harness policy allow-list implies. For production-touching jobs, gate',
    '# behind a GitHub Environment with required reviewers (Settings →',
    '# Environments) — the permissions block alone does not add human review.',
    'permissions:',
    ...permLines,
    '',
    'concurrency:',
    `  group: ${slug}-\${{ github.ref }}`,
    '  cancel-in-progress: false',
    '',
    'jobs:',
    `  ${slug}:`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    ...(spec.autonomous?.gateCommand
      ? [
          // ADR-246 §2.2: real projection of `autonomous.gateCommand` — a
          // failing exit code fails the job before the harness step runs,
          // GHA's native equivalent of a pre-flight gate. JSON.stringify for
          // the same reason as the step name below.
          '      - name: "ADR-246 autonomous gate"',
          `        run: ${JSON.stringify(spec.autonomous.gateCommand)}`,
        ]
      : []),
    // JSON.stringify, not a bare `Run ${spec.name}` plain scalar: a newline
    // in spec.name would otherwise let a step-name value break out into new
    // YAML lines (same class of gap as the header comment above, just at
    // *value* rather than *comment* position — a double-quoted YAML scalar
    // closes it the same way `description:` below already relies on).
    `      - name: ${JSON.stringify(`Run ${spec.name}`)}`,
    `        uses: ./.github/actions/${slug}`,
    '        with:',
    '          # The composite action reads the event payload + emits',
    '          # structured output. Wire your model provider key here.',
    '          task: ${{ github.event.comment.body || github.event_name }}',
    '        env:',
    '          # ADR-044: provider-agnostic. Set whichever your harness uses as a',
    '          # repo secret; unset ones are empty and the harness ignores them.',
    '          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}',
    '          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}',
    '          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
    ...(scheduledInstruction
      ? [
          // ADR-246 §2.2: real projection of `autonomous.heartbeat.instruction`
          // — read by the composite action's run step below whenever this
          // run was the schedule trigger firing, so a cron-driven heartbeat
          // carries real task content instead of the literal event name.
          `          HEARTBEAT_INSTRUCTION: ${JSON.stringify(scheduledInstruction)}`,
        ]
      : []),
    '',
  ].join('\n');
}

/**
 * Build the composite action manifest (.github/actions/<name>/action.yml).
 * Keeps the harness logic reusable across multiple workflows.
 */
export function actionYaml(spec: HarnessSpec): string {
  const slug = ghaSlug(spec.name);
  const hasPrompt = !!spec.systemPrompt;
  const hasMcp = (spec.mcpServers?.length ?? 0) > 0;
  const cadence = spec.autonomous?.heartbeat?.cadence;
  const cronCadence = cadence && looksLikeCron(cadence) ? cadence.trim() : undefined;
  const hasScheduledInstruction = !!(cronCadence && spec.autonomous?.heartbeat?.instruction);
  return [
    `# Composite action for the ${yamlCommentSafe(spec.name)} harness (ADR-033).`,
    '# Called by .github/workflows/' + slug + '.yml. Reusable across workflows.',
    `name: ${slug}`,
    `description: ${JSON.stringify(spec.description ?? 'Autonomous agent harness')}`,
    'inputs:',
    '  task:',
    '    description: The task/prompt for the harness to complete.',
    '    required: true',
    'outputs:',
    '  result:',
    '    description: Structured result emitted by the harness.',
    '    value: ${{ steps.run.outputs.result }}',
    'runs:',
    '  using: composite',
    '  steps:',
    ...(hasMcp ? [
      // ADR-044: surface the harness's MCP servers to the runner. The manifest
      // is emitted alongside the action; the entrypoint reads it to register
      // servers (the runner has no interactive `mcp add` step).
      '    - id: mcp',
      '      shell: bash',
      '      run: |',
      '        echo "MCP servers for this harness:" && cat "$GITHUB_ACTION_PATH/mcp-servers.json"',
      '',
    ] : []),
    '    - id: run',
    '      shell: bash',
    '      run: |',
    `        echo "Running ${shellDq(spec.name)} harness (non-interactive)…"`,
    ...(hasPrompt ? [
      '        # ADR-044: the harness system prompt ships next to the action.',
      '        export HARNESS_SYSTEM_PROMPT="$(cat "$GITHUB_ACTION_PATH/SYSTEM.md")"',
    ] : []),
    ...(hasScheduledInstruction ? [
      // ADR-246 §2.2: on the schedule trigger (no comment body, so $TASK
      // is otherwise the bare event name) use the heartbeat's own
      // instruction as the task instead. $GITHUB_EVENT_NAME is one of
      // Actions' always-set default env vars; $HEARTBEAT_INSTRUCTION is
      // set on the calling workflow step above and inherited here the
      // same way $ANTHROPIC_API_KEY already is.
      '        if [ "$GITHUB_EVENT_NAME" = "schedule" ] && [ -n "${HEARTBEAT_INSTRUCTION:-}" ]; then',
      '          TASK="$HEARTBEAT_INSTRUCTION"',
      '        fi',
    ] : []),
    '        # Replace with your harness entrypoint. It MUST: read $TASK,',
    '        # complete autonomously, write a structured result to',
    '        # $GITHUB_OUTPUT as result=<json>, and exit 0 on success.',
    '        echo "result={\\"status\\":\\"ok\\",\\"task\\":\\"$TASK\\"}" >> "$GITHUB_OUTPUT"',
    '      env:',
    '        TASK: ${{ inputs.task }}',
    '',
  ].join('\n');
}

/** Per-host setup runbook. */
export function installRunbook(spec: HarnessSpec): string {
  const slug = ghaSlug(spec.name);
  const perms = permissionsBlock(spec);
  const autonomous = spec.autonomous;
  const cadence = autonomous?.heartbeat?.cadence;
  const cronCadence = cadence && looksLikeCron(cadence) ? cadence.trim() : undefined;
  const projected: string[] = [];
  const notProjected: string[] = [];
  if (cronCadence) {
    projected.push('`heartbeat.cadence` → a real `schedule:` cron trigger');
    if (autonomous?.heartbeat?.instruction) {
      projected.push(
        '`heartbeat.instruction` → the scheduled run\'s task input (used only when the triggering event is `schedule`; manual/issue-comment runs are unaffected)',
      );
    } else {
      notProjected.push('`heartbeat.instruction` (empty — the scheduled run falls back to the bare event name as its task)');
    }
  } else if (autonomous?.heartbeat) {
    notProjected.push('`heartbeat` (cadence is not a 5-field cron expression, so no real trigger could be emitted)');
  }
  if (autonomous?.gateCommand) projected.push('`gateCommand` → a real pre-flight gating step (the job fails if it exits non-zero)');
  if (autonomous?.goal) notProjected.push('`goal` (no native goal/token-budget surface)');
  if (autonomous?.maxTurns !== undefined) notProjected.push('`maxTurns` (no native turn-budget surface)');
  return [
    `# Installing ${spec.name} as a GitHub Actions harness`,
    '',
    '## What landed',
    '',
    `- \`.github/workflows/${slug}.yml\` — the trigger workflow`,
    `- \`.github/actions/${slug}/action.yml\` — the reusable composite action`,
    '',
    '## Wire it up',
    '',
    '1. Commit both files to your repo on the default branch.',
    '2. Add your model-provider key as a repo secret:',
    '   `Settings → Secrets and variables → Actions → New repository secret`',
    '   (the workflow expects `ANTHROPIC_API_KEY`).',
    '3. Trigger it: `Actions → ' + slug + ' → Run workflow`, or comment on an',
    '   issue (the default `issue_comment` trigger).',
    '',
    '## Permissions (ADR-022 default-deny)',
    '',
    'The workflow grants only:',
    '',
    ...Object.entries(perms).map(([k, v]) => `- \`${k}: ${v}\``),
    '',
    'Anything not listed is denied. To widen, add the matching capability to',
    "the harness policy's allow-list and re-scaffold — don't hand-edit the",
    'workflow, or `harness mcp-scan` will flag the drift on your next PR.',
    '',
    '## Production safety',
    '',
    'For jobs that push branches or cut releases, gate the job behind a',
    'GitHub Environment with required reviewers',
    '(`Settings → Environments`). The `permissions:` block scopes the token;',
    'the Environment adds the human review the block cannot.',
    ...(autonomous
      ? [
          '',
          '## Autonomous mode (ADR-246 §2.2)',
          '',
          ...(projected.length > 0
            ? [`Projected onto this host: ${projected.join('; ')}.`, '']
            : []),
          ...(notProjected.length > 0
            ? [
                '**Not projected** on this host (documented no-op — kernel-js ' +
                  `\`HarnessSpec.autonomous\` must never be silently dropped): ` +
                  `${notProjected.join('; ')}.`,
              ]
            : []),
        ]
      : []),
    ...(spec.hooks && spec.hooks.length > 0
      ? [
          '',
          '## Hooks (ADR-246 §2.2)',
          '',
          'GitHub Actions workflow steps have no first-class lifecycle-hook ' +
            'surface distinct from job steps themselves. This harness spec ' +
            'declares `hooks` entries that are **not projected** on this host ' +
            '(documented no-op — kernel-js `HarnessSpec.hooks` must never be ' +
            'silently dropped).',
        ]
      : []),
  ].join('\n') + '\n';
}

export const adapter: HostAdapter = {
  name: HOST_NAME,
  generateConfig: (spec: HarnessSpec) => {
    const slug = ghaSlug(spec.name);
    const out: Record<string, string> = {
      [`.github/workflows/${slug}.yml`]: workflowYaml(spec),
      [`.github/actions/${slug}/action.yml`]: actionYaml(spec),
      'install.md': installRunbook(spec),
    };
    // ADR-044: ship the system prompt next to the action (read at runtime).
    if (spec.systemPrompt) {
      out[`.github/actions/${slug}/SYSTEM.md`] =
        `# ${spec.name}\n\n${spec.description ? spec.description + '\n\n' : ''}${spec.systemPrompt}\n`;
    }
    // ADR-044: ship the MCP server manifest so the runner can register them.
    if ((spec.mcpServers?.length ?? 0) > 0) {
      out[`.github/actions/${slug}/mcp-servers.json`] =
        JSON.stringify({ mcpServers: spec.mcpServers }, null, 2) + '\n';
    }
    return out;
  },
};

export default adapter;
