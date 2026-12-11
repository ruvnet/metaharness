# metaharness 0.4.27: darwin 0.16.1 (Tier-2 network isolation)

Package: `metaharness@0.4.27` only.

## Security fix

- Pins `@metaharness/darwin` to `0.16.1` (was `0.13.1`). In `0.13.0`–`0.16.0`, code running in the Tier-2 `agent` sandbox could open outbound network connections. `0.16.1` runs the Tier-2 child under an OS network sandbox (bubblewrap on Linux, `sandbox-exec` on macOS) and refuses to run Tier-2 where it cannot verify one (Windows, Linux without `bwrap`).
- On Linux, install `bubblewrap` to keep using `sandboxMode: agent`.

The jump from `0.13.1` also brings the darwin changes in `0.14.0`–`0.16.0`; see the darwin changelog. No API changes in `metaharness`.
