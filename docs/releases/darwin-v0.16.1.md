# @metaharness/darwin 0.16.1: OS-enforced network isolation for Tier-2

Package: `@metaharness/darwin@0.16.1` only.

## Security fix

In 0.13.0 through 0.16.0, code running in the Tier-2 `agent` sandbox could open outbound network connections through an object it already had in scope, with no import and nothing the static gate flagged. Node 22–24's permission model has no network scope, so the other layers could not stop it. Environment variables were already scrubbed in the child; what a malicious variant could gain was network access (cloud metadata endpoints, internal services, or an outside collector).

- The Tier-2 child now runs under an OS sandbox that denies the network, loopback and unix sockets: bubblewrap on Linux (allowlist-only filesystem), `sandbox-exec` on macOS.
- The sandbox is verified by running it against loopback and unix-socket canaries before first use and again inside the child before any variant code is imported.
- Where it cannot be established (Windows, Linux without `bwrap` or user namespaces) Tier-2 is refused: a blocked trace with exit code 99, no variant code runs, and `evolve()` does not retry unconfined. On Linux, install `bubblewrap` to keep using `sandboxMode: 'agent'`.
- The runner deletes every global that is not a core ECMAScript built-in, and the static gate bans `console`, `structuredClone`, `MessageChannel`, `MessagePort` and `performance`.

Tier 1 and the other sandboxes are unaffected. Upgrade if you run Tier-2 on variants you do not fully trust.

## Tests

New regression tests cover the network path with the static gate bypassed on purpose, the OS sandbox on its own, the in-child canary check, refusal before any variant code runs, and the global-scope strip. CI gains a job that packs the npm artifact, installs it in a clean project and runs the checks there; Linux and macOS fail rather than skip if the sandbox cannot be created.
