# dsh-edge-glow

**English** | [简体中文](README.zh-CN.md)

Apple-Intelligence-style living light around the **whole native DSH window**: it runs along the
OS window frame — title-bar edge, left, right, bottom and the rounded corners — not inside the
web page. Idle is completely clean; the glow eases in when an agent starts working, keeps flowing
through thinking / streaming / tool calls, and eases out when the turn ends (crash, stop and
cancel included).

![dsh-edge-glow — idle on the left, running on the right](preview.png)

<sub>Left: idle, the edge is clean. Right: `agent/status = running`, the light travels the whole
frame. Same 2560×1440 window in both shots, scaled to 1470×1000; the window content is
pixelated in this preview.</sub>

```
┌──────────── DSH Host process (node) ─────────────┐        ┌──── helper process ────┐
│ index.js  agent/status · api-session/status · err│  IPC   │ helper/main.js (Electron)│
│   → layer.js  busy aggregation, debounce, poll   │◀──────▶│   tracks the frame hwnd  │
│      native.js koffi → user32 / dwmapi           │ named  │   positions a click-     │
│        (window rect, DWM frame, radius, raise)   │ pipe   │   through, layered child │
│      helper-process.js spawns / reaps the helper │        │   window               │
└──────────────────────────────────────────────────┘        │   glow.html + glow.js    │
                                                             │   WebGL2 shader: living  │
                                                             │   rim + bloom + haze     │
                                                             └──────────────────────────┘
```

The host half is a normal cordis plugin in the DSH plugin ecosystem; the worker half is an
Electron process the plugin spawns and owns. No DSH file is patched, no second DSH is launched
(the helper runs `ELECTRON_RUN_AS_NODE` *unset* with the plugin folder as its app path).

The shader is a signed-distance rim: `sd` is the distance to the window rectangle, negative
outside / positive inside. A core ribbon (`exp(-|sd|/σ)`), a wide outer bloom, a dim atmosphere
and a small inward wash are gated so each only exists on its own side of the edge
(`smoothstep(0, 3σ, ±sd)`), tinted from one palette hue per point along the perimeter, with the
hue carried by a slow time flow plus two octaves of noise, and an arc position so the palette
band is shorter than the perimeter (no visible seam). Dither, a shoulder tone curve and a
canvas-edge taper keep it free of banding and hard boundaries.

The bright core is **strictly outside** the frame line. A tight line on the window's own side of
the edge reads as a stripe lying on top of the UI, so on a normal window the light stops at the
outline and the app keeps its own pixels untouched.

Only a window that **fills its monitor** gets light on the inside (`innerBand: auto`, the default).
There the rim sits on the monitor edge and its outer half is off-screen, so without something
inside the window the border would look dead. What is painted there is one *thin* ribbon of the
same palette, seated `innerInset` px inside the frame line so the two do not merge into a
double-width band, plus two short falloffs (~12 px and ~5.5 px) that carry its colour inward: it reads as
light coming out of the frame, not as a lit box drawn around it. The ribbon keeps its colour at full
saturation and gets deeper toward the window, so it can never read as a grey-white edge.
`innerWidth` (0.6) scales the ribbon's own core, `innerGain` its brightness. `innerBand: true` forces it everywhere,
`innerBand: false` never paints it.

## Install

Requires **DSH Desktop 0.3.0-rc.4 or newer** on Windows 10/11. The overlay uses the Electron binary
that DSH already ships and the `koffi` binding DSH already loads, so there is nothing to compile and
no `npm install` step.

This repository is source-only — it is not published to npm. Link the checkout into a DSH profile:

```powershell
git clone https://github.com/anonRTtty/dsh-edge-glow.git D:\dsh-edge-glow
```

Then edit `$DSH_HOME\profiles\<profile>\package.json` so the profile depends on the checkout and
lists it as a bundle:

```json
{
  "dependencies": { "dsh-edge-glow": "link:D:/dsh-edge-glow" },
  "dsh": { "profile": { "bundles": ["dsh-edge-glow"] } }
}
```

Run the profile's install so `node_modules/dsh-edge-glow` becomes a junction to the checkout (a
`link:` dependency does this, or create the junction yourself), then **restart DSH once** so the
bundle list is re-read.

| what | where |
|---|---|
| source | the checkout you cloned |
| profile dependency | `$DSH_HOME/profiles/<profile>/package.json` → `"dsh-edge-glow": "link:<checkout>"` |
| profile bundle | same file → `dsh.profile.bundles` contains `"dsh-edge-glow"` |
| link junction | `$DSH_HOME/profiles/<profile>/node_modules/dsh-edge-glow` → the checkout |
| settings file | `$DSH_HOME/dsh-edge-glow/settings.json` |

Check it is recognized: `plugin_manager list_bundles` reports
`{"name":"dsh-edge-glow","enabled":true,"installed":true,"source":"link:<checkout>"}`.

Plugin rows land in the manager on first load and fail closed until you enable them. Enable or
disable without editing files: the plugin row in the plugin manager, or the profile's
`cordis.patch.yml`. Toggling the row re-applies the plugin in the **running** Host
(`plugin_manager set_plugin target="include:dsh-edge-glow"`), so code and config changes can be
iterated without restarting DSH; only the bundle *list* needs a restart.

Since the host spawns the overlay process, a plugin that is disabled spawns nothing at all.

## What it does on the edges

* **Follows the window** every `busyPollMs` (56 ms) while lit and `idlePollMs` (260 ms) while off:
  DWM frame rect, rounded-corner radius and scale are re-read from `dwmapi`/`user32`, so moving,
  resizing, maximising, restoring and DPI changes are always in sync; the canvas is sized in DIP ×
  scale so mixed-DPI monitors cannot shift it. While the mouse is dragging the window the cadence
  drops to ~9 ms and `SetWindowPos` runs with `SWP_ASYNCWINDOWPOS` (the overlay process never blocks
  the DSH thread), so the band stays glued to the frame instead of trailing ~100 ms behind it.
* **Obeys DSH's z-order** (see the next section): the overlay is an *owned* window of the DSH
  frame hwnd (`GWLP_HWNDPARENT`), parked **directly above its owner** in the desktop z-order and
  **never topmost**, so any window that covers DSH covers the glow with it.
* **Stays on the window's own outline** (`clipToScreen`): a *monitor-filling* window (maximised, or
  snapped to the whole work area) is 8 DIP larger than the screen on every side, and its bottom
  8 DIP sit *behind the taskbar*, so there the outline is the frame ∩ monitor work area and the
  bright core lands on the edge you can actually see. Every other window is never clipped: drag it
  half off the screen and the rim travels with its own border, over the desk, instead of jumping to
  the display edge — the canvas simply overhangs the monitor and the off-screen part is not
  rendered.
* **Inward light only where it is needed** (`innerBand: auto`): a normal window gets the outer
  bloom and nothing inside; a monitor-filling window gets a thin saturated rim just inside the
  frame plus its spill. It runs on the same palette and the same travelling wave as the outside —
  not a dimmed copy and not a separate wash that swells at turn start — so the two read as one
  light source.
* **Two stages, one light** (`fullWidth`/`fullGain` vs `winWidth`/`winGain`): a monitor-filling
  window shows the rim from the inside, an ordinary window from the outside, and those two genuinely
  want different widths and brightnesses. Each mode keeps its own scale; colour and speed stay
  shared, so switching between them changes how the light *sits*, not what colour it is. 1/1 on all
  four is exactly the tuned look.
* **The light is drawn round the frame when a turn starts** (`wakeSweep`, 500 ms): instead of the
  whole rim easing in at once, a front runs one lap of the outline and the band stays lit behind it;
  the extra light then falls away again, so the resting look is still whatever `comet`/`tail` say.
  It is a transient on top of the marquee, not a second gate on it: set `wakeSweep: 0` and the old
  whole-rim fade is back.
* **One arc coordinate for both sides of the line**: the perimeter parameter that picks the
  palette colour used to be classified against the rectangle shrunk by the corner radius. Points a
  few px *inside* the frame fell into the corner branch, whose angle is constant along a quadrant,
  so the inside showed one flat colour per quadrant with a ~120° step at every edge midpoint — the
  "box of light with no gradient" look. It is now classified by the nearest edge, so the hue runs
  smoothly on both sides of the line (measured: 8.4° max step per 60 px along the top, was 119.8°).
* **No rectangular haze**: a distance field from a rectangle has rectangular iso-contours, so any
  smooth, uniform falloff — however faint — traces a frame around the window that the eye finds
  immediately. The bloom's *reach* now undulates along the perimeter and drifts slowly
  (`exp(-dOut / bloomW)`, `bloomW = 6.6…11.4 px` driven by a coarse noise field), the wide ambient
  sheet is replaced by a compact halo that is gone by ~20 px, and the far field carries a little
  grain (8 px cells, fading in past 5 px) so the tail reads as scattered light instead of a
  translucent sheet. The band itself stays clean and uniform.
* **Brightness is insensitive to geometry**: the travelling luminance wave used to be phased by a
  noise field sampled from the perimeter coordinate, so every resize — maximise, restore, or
  dragging a fullscreen window, which restores it — shifted the phase by up to 2.4 rad and the band
  flashed roughly 1.9x brighter before drifting back. The wave now runs on the perimeter coordinate
  and time alone (`0.94 + 0.06 * sin(...)`); the noise only drives the hue, where a shift reads as
  a colour change instead of a flash.
* **Never steals input**: `transparent + frame:false + focusable:false + skipTaskbar`, forced
  `WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED |
  WS_EX_NOREDIRECTIONBITMAP` — it is not in the taskbar, not in Alt-Tab, and clicks pass straight
  through to DSH.

## Z-order: the light belongs to the window, not to the desktop

The first version of the overlay used `HWND_TOPMOST`, which made it a desktop-wide window: it
kept floating over Chrome. It now uses the owned-window model instead.

* `SetWindowLongPtrW(overlay, GWLP_HWNDPARENT, frameHwnd)` makes the overlay an *owned* window of
  DSH. Windows keeps owned windows directly above their owner, follows the owner when it is
  activated, minimised or restored, and hides them with it — the same mechanism tooltips and
  `hint: true` dropdowns use. `GetWindowLongPtrW(overlay, GWLP_HWNDPARENT) === frameHwnd` is the
  invariant, and it is checked again every `busyPollMs`.
* Placement is `SetWindowPos(overlay, GetWindow(frameHwnd, GW_HWNDPREV), …)` — *insert after the
  window that already sits above DSH*. The overlay therefore lands immediately above DSH and
  immediately **below** whatever covers DSH, instead of jumping to the top of the desktop.
  `HWND_TOPMOST` is never passed; `HWND_NOTOPMOST` is passed once on attach to clear a stale
  topmost bit left by an older build.
* `HWND_TOP`/`HWND_BOTTOM`/`HWND_TOPMOST`/`HWND_NOTOPMOST` are all z-order *insert points*.
  `HWND_TOP` means "front of the non-topmost band", which would still jump over Chrome whenever
  Chrome is not topmost. That is why the insert point is computed from the owner instead of being
  hard-coded.
* There is **no foreground-window check** anywhere: the glow is not hidden when DSH loses focus,
  because a partially visible DSH must keep glowing on its visible part. Occlusion is handled by
  the compositor, per pixel.
* **The overlay never changes owner.** Its target is pinned: the first successful attach records
  the DSH process id, and from then on only windows of that process are considered, and only with
  a DSH title (`/deepseek|harness/i`). Electron gives every Chromium app the same window class
  (`Chrome_WidgetWin_1`), so a class-only search would happily adopt Chrome. Minimising DSH used to
  be enough to trigger exactly that: the iconified frame reports `-31993,-32000 146x21`, the layer
  dropped the handle on that "invalid" rect, and the fallback ("the biggest Chromium window") found
  the fullscreen browser underneath. The layer now checks hidden state *before* the rect, keeps the
  handle, and hides the overlay (`overlay hidden (frame minimised / not visible)`); the pin is only
  released when no window of the pinned process exists any more, i.e. on a DSH restart.
* **Moving a hidden overlay no longer shows it.** `place()` used to pass `SWP_SHOWWINDOW`, so the
  next geometry tick resurrected the window at its last (full-screen) position while DSH was
  minimised — visually indistinguishable from the glow jumping to whatever was behind it. Showing
  is now the job of `show()` alone, and it refuses to show while the owner is minimised or
  invisible. Visibility is re-asserted every 2 s while the light is on, so a hide done by Windows
  itself is repaired on the next poll.
* **Fades independently of the motion**: the shader's time never resets, the fade is a separate
  opacity multiplier driven by smootherstep (in) / easeInOutSine (out), so restarting a turn has
  no phase jump.
* **Lifecycle**: two independent sources — `agent/status` (`idle` ⇄ `running`, spans the whole
  driver: pre-step, generation, tool calls, drain) and the unscoped `api-session/status`
  `(sessionId, running)` that the Web UI itself uses for "thinking". Whichever fires first turns
  the light on and **both** must go quiet for it to fade, so a tool call or a silent model step
  never blinks it off. `agent/error` and `agent/disposed` can only turn it off. A 240 ms
  off-debounce keeps a turn boundary from flickering, and every transition is logged as one
  `info … light on/off (agents=N sessions=M)` line. Any unexpected helper death is detected
  (channel close, pipe EOF) and the layer re-arm restarts it; a missing renderer never leaves a
  stuck light.

## Performance

* WebGL2, one fullscreen triangle, no per-frame CPU work beyond uniforms; `fps` is capped at the
  compositor vblank (measured 50–60 fps on the reference 2560×1440 display) and `alpha` reports the
  real fade value.
* When the fade-out finishes the renderer stops requesting frames entirely (GPU idle), the host
  drops to `idlePollMs`, and the helper process exits after `keepAliveMs` (45 s) so nothing stays
  resident while DSH is idle. Effects measured live: residual after fade-out
  is at noise level (12/255 over a dark desktop after a 660 ms fade, 0 after another 2 s).
* Screen cost while lit: edge gain ≈ 294–462 over the dark desktop, ≈ 45–61 at 24 px outside,
  0 at 40 px; interior beyond 26 px is unchanged (Δ ≤ 3), so text and controls are untouched.

## Tuning

Every key below can be edited from the in-app page (设置 → 跑马灯, see the next section) and is also
a field of the row config in `cordis.patch.yml` (clamped in `config.js`). The page writes are the
ones that win: `settings.json` is layered over the patch row at load.

| key | default | meaning |
|---|---|---|
| `enabled` | `true` | master switch. `false` fades the rim out at once, releases the helper, and keeps it dark until you turn it back on — agent steps arriving in between are ignored |
| `margin` | `40` | canvas padding in DIP around the frame; bounds the outer bloom |
| `radius` | `null` | corner radius in DIP (`0`–`24`, or a negative value for "auto"); `null`/`auto` follows the DWM radius. Its box accepts the word `auto` as well as a number |
| `intensity` | `1` | global opacity of the glow (0.1–3) |
| `energy` | `1` | liveliness of the flow (0.05–3): scales how fast the colours travel and how deep the travelling wave runs. 1 is the tuned look, lower calms it down, higher makes it busier. It never changes the steady brightness |
| `saturation` | `1` | colour saturation of the ribbon (0 = pastel, 2 = vivid) |
| `flowSpeed` | `0.09` | hue travel speed along the rim; 0 freezes the colours |
| `cycles` | `1` | how many full palette turns fit on the perimeter. Rounded to whole turns — a fractional value would put a hue jump where the outline meets itself |
| `comet` | `true` | one bright head travels the outline with the light fading out behind it (the phone marquee). The head runs at the palette's own rate, so `flowSpeed` paces it too — 0.09 is about 13 s a lap. `false` restores the uniformly lit ring, palette and all |
| `tail` | `0.45` | how much of the loop the comet's tail covers (0.04–0.5). `0.45` spreads it over nearly half the frame; `0.04` leaves a lone dot; `0.5` fills exactly half and leaves the other half dark |
| `innerBand` | `auto` | inward light: `auto` = only when the window fills its monitor, `true` = always, `false` = never (strictly outside the window) |
| `innerWidth` | `0.6` | width of the inward ribbon's own core: 1 = the same falloff as the outside, 0.3–2.5 |
| `innerInset` | `2` | how many px the inward rim sits inside the frame line (0–12) |
| `innerGain` | `1.05` | brightness of the inward rim (0–2); raise it for a stronger fullscreen spill |
| `fullWidth` | `1` | rim width while the window fills its monitor, ×the tuned default (0.4–2.6) |
| `fullGain` | `1` | rim brightness in that mode (0.2–2.2), independent of width |
| `winWidth` | `1` | rim width on an ordinary window (0.4–2.6); the same pixels look thicker on a smaller frame, so this usually sits below `fullWidth` |
| `winGain` | `1` | rim brightness on an ordinary window (0.2–2.2) |
| `wakeSweep` | `500` | ms for one lap of the wake sweep: a turn start draws the light round the frame instead of fading the whole rim in at once; `0` = off |
| `clipToScreen` | `true` | keep a *monitor-filling* window's rim on the visible outline. Its frame is 8 DIP larger than the screen on every side (and 8 DIP behind the taskbar at the bottom), so without this the bright core would sit off-screen and only its faint tail would show. Ordinary windows are never clipped — the rim stays on their own border even when it is dragged off the desk |
| `fadeInMs` | `520` | ease-in length (120–4000) |
| `fadeOutMs` | `660` | ease-out length (120–4000) |
| `idlePollMs` | `260` | window-tracking cadence while off |
| `busyPollMs` | `56` | window-tracking cadence while lit (the layer polls 6× faster for ~640 ms after the frame *moves*, which is what keeps the rim glued to a drag) |
| `helperLazy` | `true` | `false` keeps the helper resident: it starts at plugin load, survives the keep-alive window and only dies when the plugin unloads. Costs one idle Electron (~90 MB) and buys a lit rim on the very first millisecond of a turn |
| `keepAliveMs` | `45000` | keep the warm helper this long after the light goes out (never shorter than the fade — the two are compared and the longer wins) |
| `noSandbox` | `true` | pass `--no-sandbox` to the helper (it renders trusted local content) |
| `electronPath` | `''` | override the helper runtime; otherwise `$DSH_HOME/electron/electron.exe` |
| `log` | `true` | write a rolling `$DSH_HOME/dsh-edge-glow/glow.log` (diag + on/off + warnings) |
| `verbose` | `false` | also log per-frame telemetry (`fps=/alpha=`) and every lifecycle event |

Example — brighter, a touch faster, debug log on:

```yaml
- id: dsh-edge-glow
  name: 'dsh-edge-glow'
  config: { intensity: 1.25, energy: 1.2, flowSpeed: 0.12, log: true }
```

## Settings page (设置 → 跑马灯)

The plugin ships a Client half (`client.js`, `dsh.client.platform: 'web'`) that registers one page in
the app's settings sidebar: id `edge-glow`, order `31` — right after 窗口尺寸 / 用量 (30) and before
the browser row.

It exposes 28 controls in 8 groups — 外观 (intensity, energy, saturation), 流动 (flowSpeed, cycles,
comet, tail),
内圈 (innerBand, innerWidth, innerInset, innerGain), 全屏/窗口两套 (fullWidth, fullGain, winWidth,
winGain), 渐入渐出 (fadeInMs, fadeOutMs, wakeSweep), 贴合
(margin, radius, clipToScreen), 性能 (idlePollMs, busyPollMs, helperLazy, keepAliveMs) and 诊断
(log, verbose, enabled). Every control carries a one-line explanation of what it does and what
overshooting it looks like, in the app's own language. The value on screen *is* the running value, so
the defaults the fields start from are the ones in `config.js`.

Editing a control POSTs it to `/api/edge-glow/settings` and the Host applies it to the live helper in
the same tick: `layer.setTuning()` rewrites the shared config object, sends `{ cmd: 'config' }` to the
renderer and forces a geometry resend, so no plugin reload and no helper restart is needed. There is
one 恢复默认值 button (two clicks within 4 s) that deletes the overrides and reloads the patch row's
values.

Why HTTP and not IPC: a Host plugin owns a `webServer` route but has no channel to the desktop
window, and the Client half can `fetch()` that route same-origin from inside the app. No extra
dependency, no build step:

| route | auth | effect |
|---|---|---|
| `GET /api/edge-glow/settings` | `anonymous` | current values + the whole field table (labels, hints, ranges, control kinds) |
| `POST /api/edge-glow/settings` | app peer (`required`) | `{ patch }` clamped, persisted, applied live |
| `POST /api/edge-glow/settings/reset` | app peer (`required`) | delete the overrides, back to the patch row |

Reads stay open so the current values can be inspected from the shell or a local tab; writes need the
desktop app's own credential, because they change what the strip looks like for real. Both directions
still pass the handler's loopback-host + same-origin check.

Persistence: `$DSH_HOME/dsh-edge-glow/settings.json`, written atomically (temp file + rename) so a
half-written file cannot silently fall back to defaults. Unknown keys and malformed JSON are dropped.
`cordis.patch.yml` stays the versioned, reviewable place for *defaults*; the page never edits it.

## Verified behaviour

All of this was measured on the running app (2560×1440, scale 1), not inferred from the code, using
throwaway probes (`zquery.mjs`, `cover.ps1`, `pick.ps1`, `winop.mjs`, `move.mjs`) and the selftest
described under [Development](#development).

| test | how | result |
|---|---|---|
| full occlusion | opaque topmost window over frame + margin | all four rims read the cover colour, overlay rank = frame rank − 1, below the cover |
| partial occlusion | same window over the right half only | left/top-left/top rims still glow, covered part dark |
| normal window in front | non-topmost opaque window, activated | glow occluded under it, still visible on the uncovered rim |
| minimise / restore | a window-identity probe — `ShowWindow(SW_MINIMIZE)` / `SW_RESTORE` on the real frame | 13/13 assertions: overlay hidden while minimised, `layer.hwnd` and `targetPid` unchanged, no other window adopted over 8 polls, `vis=true` again after restore with the canvas still covering the frame |
| minimised frame is not lost | a rect probe on the iconified frame | iconified frame reads `-31993,-32000 146x21` (`iconic=true`); the old code saw `height < 100` and cleared its handle — the new code returns `{hidden:true}` and keeps it |
| glow follows no other window | regression test above, plus the pre-fix live log | before: minimising logged `DSH window not found yet; waiting` then re-attached; after: `overlay hidden (frame minimised / not visible)`, single attach line, `targetPid` constant |
| move / resize | `SetWindowPos` to 520,380 1600×700 | overlay tracked to frame−40/+80 on the same poll tick, rims lit at the new corners |
| dragged off the screen | an off-screen drag probe — frame moved to `-300,209` (300 px past the left edge) with the light on | the rim stays on the *window's* top edge: `y=205..209` reads `128,72,138` → `182,151,217` (sat 0.48 → 0.30), the same profile as on-screen; the display border at `x=0..3` reads `247,247,247` (sat 0.00, plain DSH panel) — before the fix the ribbon ran down the screen edge instead; canvas `-340,169 2163x975`, corner radius kept |
| ex-style | `GetWindowLongPtrW(GWL_EXSTYLE)` | `0x82800a0` — no `WS_EX_TOPMOST`, no `WS_EX_APPWINDOW` |
| normal window edge | 1 px scan across the top edge and `probe` | outside `0.18 0.30 0.51 0.59` at 20/12/6/2 px, inside `0 0 0 0 0` — no light on the app's own pixels |
| fullscreen inward light | screen samples on the top and left edges while maximised, single overlay only | top `y=2` `#F88061` (sat 0.61, value 248), `x=300` `#F86B94` (sat 0.57), left `x=2` `#F46DB7` (sat 0.55): one thin saturated rim 2 px inside the frame, then `sat 0.53 → 0.42 → 0.33 → 0.19 → 0.06 → 0.02` at 4/6/8/12/20/30 px — the spill dies out by ~32 px with no plateau |
| no visible canvas edge | vertical profile at `x=1280` while maximised, single overlay only | sat reaches `0.00` by `y=36` and the shader multiplies the final alpha by `smoothstep(0, 12 dpr px, distance to the canvas edge)` |
| far field has a contour, not a frame | `tail` probe: alpha at −30/−24/−18/−12/−6 px, three columns along the top edge | `0.02 0.05 0.09 0.18 0.41 · 0.03 0.05 0.11 0.19 0.43 · 0.03 0.06 0.12 0.24 0.49` — the reach differs from place to place (and drifts over seconds), so the falloff has no single straight iso-line; the whole halo is under 0.02 by 30 px out |
| palette continuity along the rim | hue every 60 px along the top inner rim (y=3) while maximised | 312 → 314 → 321 → 325 → … → 352 → 355 → 359 → 3 → 7 → 11 → 12 → 11: max 8.4° step per 60 px (was 119.8° with one flat colour per quadrant) |
| fullscreen bottom edge | screen samples at `x=1280` while maximised | bright core 4 px above the taskbar (`#87E1EC`, value 236), decaying inward `#8BCED8` → `#CBF4F9`; before the geometry fix this edge showed no light at all |
| maximised clip | `ShowWindow(SW_MAXIMIZE)` → frame `-8,-8 2576×1408`, canvas `-40,-40 2640×1472` | log `rim clipped to the visible outline (l,t,r,b = 1,8,1,1 px of 2640x1472); inward glow on`; at `y=0` the top edge reads the ribbon itself — `(247,219,203)` warm at x=520, `(186,231,247)` cyan at x=1980, fading into the panel by `y≈18` |
| hue continuity | 40 px hue scan along the top rim, lit | largest step between neighbours `7.5°` — no seam at the top-left corner (a fractional `cycles` used to put a `0.15`-turn jump exactly there) |
| constant brightness across mode changes | rim pixel value at `(1280, 2)` sampled while maximising and then restoring, single overlay | `206 / 206 / 215 / 209 / 211 / 214` at 0.1 / 0.3 / 0.6 / 1.0 / 1.8 / 3.0 s — flat within 4 % (before: a `1.6–1.9x` flash for ~1 s after every mode change, repeating when a maximised window was dragged) |
| settings round-trip | the settings handler driven over the real router | 28 assertions: `GET` is anonymous, `POST` requires the session cookie, a cross-origin write is `403`, the payload is 7 groups / 21 fields, a write applies *and* persists to `settings.json`, `99` clamps to `3`, `auto` ⇄ `null` for `radius`, an unknown key is `400`, reset deletes the file and returns the patch defaults |
| control access | the client module rendered headlessly | every field renders, slider and number describe each other (`aria-describedby`), the segment group answers ←/→/↑/↓ with exactly one commit per keypress, Enter commits once and Escape not at all |
| resident helper | selftest `--tune '{"helperLazy":false,"keepAliveMs":910}'` | with a 910 ms keep-alive the helper stays up after the fade (`helper=true`) instead of being reaped; `dispose` still kills it |
| light returns after a pause | selftest `--busy=12 --busy-again=19` | alpha `0.64` fading at t=16 s, `wanted=true` again at t=20 s, back to `alpha=1 fps=60` by t=22 s — the `pause` sent on hide no longer latches |
| full-monitor detection | `native.monitorRect` (rcMonitor) instead of the work area | a borderless window that covers the taskbar counts as fullscreen again; before this the inward band never appeared for such a window |
| minimise → restore | minimised the real frame with the light on, restored 1.2 s later, sampled the rim at 60 ms | the rim reads the desktop (`1,1,3`) while minimised and is back at full colour **~0.5 s** after `SW_RESTORE`: `1,1,3 → 58,46,41 → 188,149,129 → 206,164,141` at 0 / 209 / 409 / 489 ms. Two bugs fixed: `hideOverlay` left `active` true so the restore was a no-op for the renderer, and it stayed paused until the 4 s liveness probe re-kicked it; the renderer also latched off on `document.visibilityState === 'hidden'` after `ShowWindow(SW_HIDE)` |

## Troubleshooting

* **Nothing happens at all**: read `$DSH_HOME/dsh-edge-glow/glow.log`. It starts
  with a `diag plugin apply …` line, then `edge-glow: layer armed`. A `warn … Win32 layer
  unavailable (… koffi unavailable …)` means the koffi binding could not be located — the DSH Host
  process is started with **no `DSH_*` environment at all**, so `native.js` discovers the install
  root from `process.execPath` (the DSH binary) and `process.argv`, then walks for
  `node_modules/koffi` (plain, or inside `app.asar`). If it still fails, run the same file under
  `"<DSH exe>" script.mjs` with `ELECTRON_RUN_AS_NODE=1` to reproduce.
* **No glow, no process**: the helper runtime was not found. Set `electronPath` (any Electron ≥ 30
  works) or install a plugin that ships one; the error names the paths it tried.
* **The helper starts and dies in a loop**: `glow.log` shows `helper failed N×; retrying in Ns`.
  The gap doubles up to 12 s, so a broken runtime cannot spawn an Electron every second; fix the
  cause (see the two rows above) and the next turn clears the backoff. A helper that never reports
  an overlay within 3 s is killed and counted as a failure instead of holding a "starting" state
  forever.
* **The light stays on after a turn ended**: a lost `turn/end`, a crashed agent or an unusual
  session id used to leave the rim lit for good. Every "busy" source now carries a timestamp: a turn
  with no other claimant expires after 45 min of silence, `agent/status`/`api-session/status`
  entries expire after 30 min, and 3 h of continuous light is cleared outright. All three end in
  the normal fade-out.
* **Glow appears but sits still / wrong place**: check `glow.log` lines `attached to frame`,
  `overlay ready hwnd=… dpr=…` and the `fps=/alpha=` metrics; `probe[...]` shows the alpha profile
  across the rim (negative offsets are *outside* the frame).
* **The rim trails a fast drag**: window tracking is a poll, not a callback — the Host is a plain
  Node child process with no Win32 message pump, so `SetWinEventHook` callbacks never arrive (a
  probe that moved the frame under an installed hook produced zero callbacks; the code keeps the
  binding but does not install it). Instead the poll runs 6× faster for 640 ms after the frame
  *moves*, which holds the rim to within one 16 ms drag step. If it ever lags, the knobs are
  `busyPollMs` (56) and `flowSpeed` — not a hook.
* **The glow floats over other apps**: that is the old `HWND_TOPMOST` build. Reload the plugin
  (toggle it off/on) or restart DSH; the current build reports
  `info edge-glow: attached to frame hwnd=… (owned, not topmost)` and `native.js` no longer
  contains `HWND_TOPMOST` as an insert point. You can confirm the invariant with any window inspector: the overlay's extended style
  (`ex=0x…`) must not have `0x8`, and the overlay rank must be exactly frame rank − 1.
* **No light inside the window**: that is the default for a normal (non-maximised) window — the
  light deliberately stops at the outline. A maximised window gets an inward wash; if it is too
faint against DSH's bright panel, raise `innerGain` (1.3–1.8) or `innerWidth` (1.3). Only a
  window that covers its monitor gets it: check the log line ends with `inward glow on`.
  `innerBand: true` forces it on for normal windows, `false` switches it off everywhere.
* **The rim takes seconds to come back after minimising**: three things had to change — `hideOverlay`
  used to leave `active` set, so `showOverlay` + `setActive(true)` on restore sent the renderer
  nothing and it stayed paused until the 4 s liveness probe re-kicked it; the renderer latched off
  on `document.visibilityState === 'hidden'`, which Chromium can leave set after
  `ShowWindow(SW_HIDE)`; and the hidden-state poll ran at 260 ms. Now the restore path sends
  `state active` immediately, the loop is driven by the pause/pause-clear protocol only, and a
  hidden frame is polled every 60 ms. Measured return time: ~0.5 s.
* **The light seems to vanish when maximised**: check `clipToScreen` and the log line
  `rim clipped to the visible outline (l,t,r,b = …)`. A maximised frame is 8 DIP larger than the
  screen on every side, so before the clip was added the bright core sat off-screen and only its
  pale inward tail reached the UI. With `clipToScreen: true` the shader slides the whole ribbon onto
  the visible outline, so the core lands on the screen edge.
* **The band flashes brighter for a second after a mode change** (maximise, restore, or dragging a
  maximised window): a build older than the current one phased its luminance wave with a noise
  field sampled from the perimeter coordinate, so a resize shifted the wave phase and then let it
  drift back. The wave is now perimeter-and-time only; if you still see a step, confirm the helper
  was restarted (toggle the plugin) and that `glow.js` contains
  `float wave = 0.94 + 0.06 * sin(`.
* **A faint rectangular frame around the band**: a rectangle's distance field has rectangular
  iso-contours, so a smooth uniform falloff always traces a frame. Three knobs in the shader shape
  the far field: `bloomW` (base 6.6 px, undulation 4.8) sets how far the bloom reaches; `reach`
  (base 13 px) sets the compact halo; the `grain` block (8 px cells, ±22 %) sets how mottled the
  tail is. Raising the bloom or reach bases widens the halo and brings the frame back; making the
  grain stronger makes it read as noise.
* **A faint band floats inside the border instead of hugging it**: also `clipToScreen` — for a
  *monitor-filling* window the outline is the frame **∩ monitor work area**, so the bottom edge
  stops above the taskbar instead of hiding 8 DIP behind it.
* **The band jumped to the screen edge when the window was dragged off the desk**: the clip used to
  apply to every window, so the ribbon's iso-line snapped to the display border. It is now only
  applied to a monitor-filling window; any other window keeps its rim on its own border, even when
  that border is outside the screen (the canvas overhangs, the off-screen part is never drawn).
* **Toggling the plugin mid-turn** re-arms an empty layer: it has not seen the current turn's
  `turn/start`, so the light comes back on the *next* turn rather than immediately.
* **`ELECTRON_RUN_AS_NODE` is set globally** by the DSH host for its own children — the plugin
  strips it from the helper's env, but if you test the helper by hand do the same, or Electron
  refuses its GUI flags.

## Development

This repository ships the plugin only. The probes behind the numbers above — a headless host
selftest that drives the plugin module through a fake cordis context, a window-identity regression
test, and pixel samplers that read the live overlay — are development scripts and are not
distributed here.

The selftest accepts `--tune-file=<json> --tune-at=<sec>`: it calls `layer.setTuning()` mid-run,
exactly what the settings page does, so `state` lines show the live retune (for example
`intensity: 2.2` took the top-edge peak from 0.87 to 1.00 and the mid-slope from 0.46 to 0.91
within 2 s).

⚠️ **Only one overlay may run per user-data directory.** The helper takes a single-instance lock, so
a second host that spawns a helper makes both exit (`helper exited (code=0) after ~300ms`) and the
live layer respawns in a ~3 s loop. Disable the plugin row in the plugin manager before pointing any
probe at a live DSH window, then enable it again.
