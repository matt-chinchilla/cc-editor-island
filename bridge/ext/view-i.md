<!-- Copyright (C) 2026 Circuit Center Inc -->
<!-- SPDX-License-Identifier: MIT -->
<!-- part: requests -->
| `view.get` | none | `{ x: number, y: number, w: number, h: number }` |
| `view.set` | `{ x: number, y: number, w: number, h: number }` | `{}` |
<!-- part: section -->
### view.get and view.set

The part of the board a `pcb` frame shows, as a box in millimeters in the board's own coordinates: `x` and `y` its left and top, `w` and `h` its width and height (island `v0.2.3-cc29`, on any engine with `kicadCollabGetViewport` and `kicadCollabFitViewport`; a host gates both on `ev.ready` `caps` listing `viewBox`, which only a `pcb` frame lists). They are what a host's saved viewports stand on: KiCad's own Viewports list is part of its Appearance panel, which the island never shows.

- `view.get` takes no args and answers the box in view now. The box is exact at any screen density (the engine reports the drawing's size and its scale in the same CSS pixels). It is answered while a `board.check` runs.
- `view.set` brings a box into view, whole and centered: the engine works the zoom out from this frame's own drawing, so a box of another shape than the drawing is shown with room beside it or above and below it, never cut. A set of the box a `view.get` answered leaves the view as it was. The answer comes once the engine shows the box (the view's center is the box's; measured, the fit lands on the engine's next turn, within about 40 ms). The view is steered: a fit that was holding ends (see `view.fit`).
- The checks, in order: the args (`bad_args`: `view.get` with any arg; `view.set` with anything but exactly `x`, `y`, `w` and `h`, `x` and `y` finite numbers from -5,000 to 5,000 and `w` and `h` from 0.001 to 10,000); a `pcb` frame (`unsupported` elsewhere); the engine (`not_ready` before `ev.ready`, `unsupported` naming the missing export); a board opened by `project.open` or `project.import` (`not_ready`); no load parked, no popup menu or dialog up and no placed item hanging off the pointer (`busy`). `view.get` answers `not_applied` when the engine reports no view (a drawing of no size), `view.set` when the engine refuses the fit or does not show the box within about 1.5 s.
