<!-- Copyright (C) 2026 Circuit Center Inc -->
<!-- SPDX-License-Identifier: MIT -->
<!-- part: requests -->
| `tool.start` | `{ name: string }` | `{}` |
<!-- part: section -->
### tool.start

Starts one of KiCad's tool actions by name as KiCad's own toolbar button starts it: with no position, so the tool waits for the reader's own click (island `v0.2.3-cc31`, on an engine with `kicadStartTool`, engine build T19c; a host gates it on `ev.ready` `caps` listing `toolStart`, which every editor frame of such an engine lists). It is for a host's own tool buttons. `key.press` of the tool's key and `action.run` of its name start the tool as the key does: KiCad gives the action the cursor's place, and a tool that begins on a place (the router, the wire and line tools) starts at once wherever the pointer last stood on the drawing, which after a press on a button of the host's is nowhere the reader chose.

- `name` is the action's name (`pcbnew.InteractiveRouter.SingleTrack`). The checks are `action.run`'s, in its order: the args (`bad_args`); an action the island holds in this frame (`held` naming it, before the engine is asked); the engine (`unsupported` naming `kicadStartTool`); a document open (`not_ready`); an action whose window of KiCad's has no door in this frame (`unsupported`); a load parked, a popup or a dialog up, or a placed item hanging off the pointer (`busy`). The engine's own answers: `unknown_action` naming it, `busy`, `not_ready`.
- Queued, as `key.press` is. The answer comes when the engine has taken the start; the tool is reported by `ev.tool` where the frame lists `activeTool`.
