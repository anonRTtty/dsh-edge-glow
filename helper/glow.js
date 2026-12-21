'use strict';
/**
 * Siri-style edge glow renderer.
 *
 * One full-viewport WebGL2 quad. The fragment shader builds a rounded-rect
 * outline in physical pixels, converts the pointer position into a
 * perimeter-arc coordinate, and paints four stacked light layers (core line,
 * inner spill, outer bloom, ambient haze) whose colour comes from a palette
 * that travels along the outline. Every animated term is driven by either the
 * perimeter coordinate or wall-clock time, so the loop has no seam and never
 * restarts at phase zero.
 *
 * Fade-in / fade-out are independent of that motion: `u_alpha` is the only
 * value the task lifecycle touches.
 */
(() => {
  const canvas = document.getElementById('glow');

  /* ------------------------------------------------------------ tuning  */
  const DEFAULTS = {
    fadeInMs: 520,
    fadeOutMs: 660,
    intensity: 1.0,
    energy: 1.0,         // liveliness of the flow (1 = tuned look)
    flowSpeed: 0.09,
    cycles: 1,
    saturation: 1.0,
    innerBand: 1,        // host geometry overrides this (see scene.inner)
    innerWidth: 0.6,
    innerGain: 1,
    innerInset: 2,
    comet: 1,            // 1 = one travelling head (the marquee), 0 = lit ring
    tail: 0.45,          // how much of the loop the (outer) tail covers
    tailInner: 0.45,     // and the same for the inner loop's inward spill
    wakeSweep: 500,      // ms for one lap of the wake sweep; <20 = off
    fullWidth: 1,        // rim width while the window fills its monitor
    fullGain: 1,         // rim brightness in that mode
    winWidth: 1,         // rim width on an ordinary window
    winGain: 1,          // rim brightness on an ordinary window
    probe: 0,            // 1 = pixel readback telemetry (settings: verbose)
  };
  const tuning = { ...DEFAULTS };

  /* ------------------------------------------------------------ shaders */
  const VERTEX = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}`;

  const FRAGMENT = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  u_res;       // canvas size, physical px
uniform float u_margin;    // physical px from canvas edge to the window edge
uniform vec4  u_clip;      // physical px of the frame off the monitor: l, t, r, b
uniform float u_radius;    // window corner radius, physical px
uniform float u_time;      // seconds, wall clock
uniform float u_alpha;     // lifecycle fade, 0..1
uniform float u_energy;    // 0 quiet .. 1 busy
uniform float u_scale;     // device pixel ratio
uniform float u_intensity;
uniform float u_flow;
uniform float u_cycles;
uniform float u_sat;
uniform float u_comet;     // 1 = one head travels the loop and the light behind it fades out
uniform float u_tail;      // how much of the loop the tail covers, 0.04..1
uniform float u_tailIn;    // and the same for the inner loop's inward spill
uniform float u_phase;     // the head's position in whole turns, integrated on the CPU
uniform float u_wakeAt;    // when the last wake sweep started, seconds; <0 = none
uniform float u_wakeDur;   // how long one lap of the wake sweep takes
uniform vec2  u_modeWidth; // x = monitor-filling, y = window: rim width scale
uniform vec2  u_modeGain;  // x = monitor-filling, y = window: brightness scale
uniform float u_inner2;     // 1 = the inner ribbon mirrors the outer one (monitor-filling windows)
uniform float u_innerWidth; // inner ribbon width, relative to the outer one
uniform float u_innerGain;  // inner ribbon brightness, relative to the outer one
uniform float u_innerInset; // CSS px between the outline and the inner ribbon's core

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * vnoise(p);
    p = p * 2.03 + vec2(17.3, 9.1);
    a *= 0.5;
  }
  return v;
}

vec3 stop(int i) {
  if (i == 0) return vec3(0.373, 0.510, 1.000);   // indigo blue
  if (i == 1) return vec3(0.243, 0.855, 0.918);   // cyan
  if (i == 2) return vec3(0.573, 0.443, 1.000);   // violet
  if (i == 3) return vec3(1.000, 0.447, 0.788);   // pink
  return vec3(1.000, 0.647, 0.435);               // warm apricot
}

/** Periodic stop lookup for the palette spline. */
vec3 stopAt(int i) {
  int m = i;
  if (m < 0) m += 5;
  if (m > 4) m -= 5;
  return stop(m);
}

/**
 * Periodic Catmull-Rom palette.
 *
 * A per-segment smoothstep (the previous version) has zero slope at every
 * stop, so each colour change stalls at a stop and then rushes: the result
 * reads as five flat bands with hard transitions between them. A cardinal
 * spline keeps the slope continuous across the stops, which is what makes the
 * palette look like one gradually shifting ribbon.
 */
vec3 palette(float t) {
  float x = fract(t) * 5.0;
  float fi = floor(x);
  int i = int(fi);
  float f = x - fi;
  vec3 c0 = stopAt(i - 1);
  vec3 c1 = stopAt(i);
  vec3 c2 = stopAt(i + 1);
  vec3 c3 = stopAt(i + 2);
  float f2 = f * f;
  float f3 = f2 * f;
  vec3 c = 0.5 * (2.0 * c1
                + (-c0 + c2) * f
                + (2.0 * c0 - 5.0 * c1 + 4.0 * c2 - c3) * f2
                + (-c0 + 3.0 * c1 - 3.0 * c2 + c3) * f3);
  c = clamp(c, 0.0, 1.0);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return mix(vec3(l), c, clamp(u_sat, 0.0, 2.0));
}

/** Signed distance to the rounded outline plus the perimeter coordinate. */
void outline(vec2 p, vec2 b, float r, out float sd, out float arc01) {
  vec2 inner = max(b - r, vec2(0.0));
  vec2 q = abs(p) - inner;
  sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;

  float wx = inner.x;
  float wy = inner.y;
  float arcLen = PI * 0.5 * r;
  float total = max(4.0 * (wx + wy) + TAU * r, 1e-4);

  float a = 2.0 * wx;                                   // top edge end
  float c = a + arcLen;                                 // right edge start
  float e = c + 2.0 * wy + arcLen;                      // bottom edge start
  float g = e + 2.0 * wx + arcLen;                      // left edge start

  /* Which piece of the outline is nearest? Classifying on q (the rect shrunk
     by r) only works *on* the outline. A point a few px inside the frame -the
     whole inward band -has q.x <= 0 and q.y <= 0, so it used to fall into the
     corner branch, whose angle is constant along a quadrant. That flattened the
     hue into one colour per quadrant with hard steps at the edge midpoints: the
     "box of light with no gradient" look. Classify by the nearest edge instead,
     which stays correct for the entire band on both sides of the line. */
  float dxEdge = abs(p.x) - wx;   // > 0: beyond the left/right edge
  float dyEdge = abs(p.y) - wy;   // > 0: beyond the top/bottom edge

  float s;
  if (dxEdge > 0.0 && dyEdge > 0.0) {
    /* Real corner: walk the arc by angle. */
    vec2 center = vec2(p.x >= 0.0 ? inner.x : -inner.x, p.y >= 0.0 ? inner.y : -inner.y);
    vec2 dir = p - center;
    float phi = atan(dir.y, dir.x);
    float f;
    if (p.x >= 0.0 && p.y >= 0.0) {
      f = 1.0 - phi / (PI * 0.5);                       // top-right, ends at +x
    } else if (p.x >= 0.0) {
      f = -phi / (PI * 0.5);                            // bottom-right
    } else if (p.y < 0.0) {
      float phi2 = phi < 0.0 ? phi + TAU : phi;
      f = (1.5 * PI - phi2) / (PI * 0.5);               // bottom-left
    } else {
      f = (PI - phi) / (PI * 0.5);                      // top-left
    }
    f = clamp(f, 0.0, 1.0);
    float start = (p.x >= 0.0 && p.y >= 0.0) ? a
                : (p.x >= 0.0 ? c + 2.0 * wy : (p.y < 0.0 ? e + 2.0 * wx : g + 2.0 * wy));
    s = start + f * arcLen;
  } else if (dyEdge >= dxEdge) {
    /* Nearest edge is horizontal: top or bottom. */
    s = p.y >= 0.0 ? (p.x + wx) : (e + (wx - p.x));
  } else {
    /* Nearest edge is vertical: right or left. */
    s = p.x >= 0.0 ? (c + (wy - p.y)) : (g + (p.y + wy));
  }
  arc01 = fract(s / total);
}

/* Marquee falloff behind the head, shared by both loops so they always agree on
   the shape of the tail and only differ in how far it reaches.
   Squared, not eased: a smoothstep tail keeps ~10% alpha a third of the way
   back round, and 10% of a bright rim is still a visible frame - the whole
   outline read as lit and the marquee collapsed back into the old ring.
   Squared drops the far tail under 2%, which is where it actually disappears,
   and it keeps the near tail bright instead of thinning it.
   The toe: alpha is quantised to bytes and composited over a dark desktop, so a
   5% tail is still a visible grey sheen running the rest of the frame. This
   shrinks the bottom of the curve to nothing without inverting it: multiplying
   by a smoothstep of itself keeps the fall monotone while pulling everything
   below ~a third close to zero. */
float cometFade(float hd, float tail) {
  float reach = clamp(tail, 0.04, 1.0);
  float k = clamp(hd / reach, 0.0, 1.0);
  float rest = 1.0 - k;
  float dwell = rest * rest;
  dwell *= smoothstep(0.0, 0.18, dwell);
  return dwell;
}

void main() {
  vec2 center = u_res * 0.5;
  vec2 halfWin = max(center - u_margin, vec2(1.0));
  vec2 p = gl_FragCoord.xy - center;

  /* The rim follows the outline that is *visible*. */
  /* The host already gives the canvas the *visible* outline inset by the same
     margin on every side, so the window edge is at halfWin whatever the frame
     does off-screen; u_clip stays reserved (the host sends zeros). */
  float radius = clamp(u_radius, 0.0, min(halfWin.x, halfWin.y));
  float sd;
  float arc01;
  outline(p, halfWin, radius, sd, arc01);

  float S = max(u_scale, 0.5);
  /* Fullscreen and windowed are two different looks, not one look shown twice:
     a monitor-filling frame shows the rim from the inside, an ordinary window
     from the outside. Each mode carries its own width and brightness scale so
     a single compromise value does not have to suit both. 1/1 is the old look. */
  float modeIdx = step(0.5, u_inner2);
  float rimW = max(mix(u_modeWidth.y, u_modeWidth.x, modeIdx), 0.05);
  float rimG = max(mix(u_modeGain.y, u_modeGain.x, modeIdx), 0.0);
  /* Only the border band carries light: skip the whole interior and the far
     outside before touching noise. Coherent branches, big GPU saving.
     The limit never drops to 0: the rim is centred on the outline, so its inner
     tail has to survive a couple of px past the line or the rim gets clipped by
     its own early-out and leaves a dark hairline between glow and frame. */
  float wrap = clamp(u_innerWidth, 0.05, 2.5);
  /* How far inward the early-out below keeps computing. It has to be past the
     point where the inward tails are actually gone: the haze's sigma is
     12*rimW (~16 px at the tuned width), so at the old 52 px limit it still
     carried ~4% alpha, and the early-out clipped that remainder with a 1 px
     step - a straight line parallel to every frame edge, which on a bright
     panel is the "box around the band" the eye keeps finding. 96 px is ~6
     sigma, where less than a level is left to cut. Fill rate only grows inside
     the border band; the interior and the far outside are still skipped. */
  float innerLimit = u_inner2 > 0.5 ? 96.0 * S : 6.0 * S;
  if (sd > 110.0 * S || sd < -innerLimit) {
    outColor = vec4(0.0);
    return;
  }

  float t = u_time;
  float ang = arc01 * TAU;
  vec2 loop = vec2(cos(ang), sin(ang));

  float n1 = fbm(loop * 1.30 + vec2(t * 0.052, -t * 0.034));
  float n2 = fbm(loop * 2.65 + vec2(-t * 0.041, t * 0.067) + 5.2);

  /* An integer number of palette turns around the perimeter, so the seam
     where arc01 wraps 1 -0 lands on the same hue. A fractional count (the
     old 1.15 default) leaves a colour step of 0.15 turns right there, which
     is what read as a hard transition near the top-left corner. The noise
     amplitudes are gentler for the same reason: they were bending the hue
     fast enough to look grainy rather than fluid. */
  float turns = max(1.0, floor(u_cycles + 0.5));
  /* Energy is liveliness, not brightness: it scales how fast the colours travel
     and how deep the travelling wave runs. 1 reproduces the tuned look exactly,
     so the default is unchanged; lower calms the ribbon down, higher gives it
     more pulse. */
  float energy = clamp(u_energy, 0.05, 3.0);
  float flowRate = 0.55 + 0.45 * energy;
  float hue = arc01 * turns + t * u_flow * flowRate
            + 0.30 * (n1 - 0.5) + 0.14 * (n2 - 0.5);
  /* Unwrapped hue grows without bound; after hours of uptime the palette
     lookup would start quantising into visible steps. */
  hue = fract(hue);

  /* Marquee: one head travels the loop, the light behind it fades to nothing.
     The distance is folded into 0..0.5 instead of keeping a sign: a signed
     value has to snap back at the far side of the loop, and that snap lands on
     screen as a hard end - a marquee that reads as a bar cut off at a random
     point. Folded, the far half is simply dark, reached with zero slope, so
     nothing can step anywhere. u_phase is integrated on the CPU, so a change
     of speed moves the head instead of teleporting it. */
  float dwell = 1.0;
  float dwellIn = 1.0;
  float headK = 0.0;
  if (u_comet > 0.5) {
    float behind = fract(u_phase - arc01);
    float hd = abs(behind > 0.5 ? behind - 1.0 : behind);
    /* The outer loop and the inner loop can run different tail lengths, so the
       two sides fade out independently from the same head. */
    dwell = cometFade(hd, u_tail);
    dwellIn = cometFade(hd, u_tailIn);
    float hq = hd / 0.018;
    headK = exp(-hq * hq);
  }

  /* ---- wake sweep -------------------------------------------------------
     The host pings a wake when a turn starts. One lap of the outline in
     u_wakeDur, and the light lights up behind the travelling front - the band
     is "drawn" round the frame rather than fading in as a whole. The extra
     light then falls away again over the second half of the window, so the
     resting look is still whatever comet/tail say: this is a transient, not a
     gate on the marquee. front is the bright leading edge. */
  float wake = 0.0;
  float front = 0.0;
  if (u_wakeAt >= 0.0) {
    float p = clamp((t - u_wakeAt) / max(u_wakeDur, 0.001), 0.0, 1.0);
    float lit = 1.0 - smoothstep(p - 0.10, p + 0.02, arc01);
    float settle = smoothstep(0.58, 1.0, p);
    float fw = (arc01 - p) / 0.045;
    front = exp(-fw * fw);
    wake = lit * (1.0 - settle) * (0.80 + 0.70 * front);
  }

  vec3 cCore = mix(palette(hue), vec3(1.0), 0.44);
  /* A touch of white right at the head: a moving light source is brightest at
     its core, and the same hue everywhere makes it read as a highlight sliding
     along a static band. headK is a soft gaussian, so this cannot sparkle. */
  cCore = mix(cCore, vec3(1.0), 0.42 * headK * u_comet);
  vec3 cOut  = palette(hue + 0.085);
  vec3 cAmb  = palette(hue + 0.040);

  float dOut = max(sd, 0.0);
  float dIn = max(-sd, 0.0);

  /* Inside/outside gates. Without them every term that reads max(sd,0) or
     max(-sd,0) sits at its full plateau on the wrong side of the edge, which
     floods the window interior (and the desktop) with a flat veil. */
  float inGate = smoothstep(0.0, 3.0 * S, -sd);
  float outGate = smoothstep(0.0, 3.0 * S, sd);

  /* Layer widths in CSS px (scaled): a tight bright rim, a quick bloom, and a
     wide ambient haze. The rim is what reads as "lit edge"; the rest is what
     makes it feel like light instead of a line.
     The rim is centred *on* the outline. It used to be gated by outGate, a
     gate that starts at zero on the line: its peak therefore landed ~3 px
     outside the window, so the band looked wider than the window and a dark
     hairline was left between the glow and the frame. It is symmetric about
     the line only in the sense that the brightest point *is* the line: the
     window's own side of it decays faster (1.1 px vs 2 px), so the rim hugs the
     border instead of painting a stripe along the first few px of the UI. */
  float core = exp(-dOut / (1.3 * S * rimW)) * exp(-dIn / (1.1 * S * rimW));
  /* The bloom's *reach* varies along the perimeter and drifts slowly. A single
     fixed sigma makes every iso-contour of the falloff a rectangle - straight
     lines the eye reads as a frame around the window, whatever the alpha level.
     Undulating the width (and, more gently, the strength) breaks the straight
     contour into an uneven, cloud-like edge: light bleeding off the band rather
     than a rectangle of light around it. */
  float bloomNoise = fbm(p * 0.0075 + vec2(t * 0.010, 1.7));
  float bloomW = (6.6 + 4.8 * bloomNoise) * S * rimW;
  float bloomGain = 0.85 + 0.30 * fbm(p * 0.004 + vec2(3.1, t * 0.006));
  float outer = exp(-dOut / bloomW) * outGate * bloomGain;
  /* The wide ambient sheet was mathematically a rectangle: the iso-contours of
     a rectangle's distance field are rectangles, so however gently the sheet
     faded, its outer edge still traced a frame around the window - the faint
     box the eye kept finding. It is replaced by a compact halo whose *reach*
     varies along the perimeter and slowly drifts, so the light ends on an
     uneven, cloud-like contour the way a tube of light bleeds into the air, and
     it is fully gone well before the canvas stops. */
  float reach = (13.0 + 4.0 * (fbm(p * 0.006 + vec2(t * 0.008, 3.7)) - 0.5) * 2.0) * S * rimW;
  float ambT = clamp(dOut / max(reach, 2.0), 0.0, 1.0);
  float amb = (1.0 - ambT) * (1.0 - ambT) * outGate;

  /* Inner ribbon (monitor-filling windows only): the same light seen from the
     inside -a thin coloured rim pressed against the frame, then two wide tails
     spilling into the panel. innerWidth only sharpens the rim; the tails keep their
     own widths, so a thin band still radiates.
     It also gets its own barely-whitened tint. A whitened colour composited
     over a bright panel turns into a grey veil: that is exactly what read as
     "a box of light with no colour of its own, only the band is tinted". */
  float dRing = dIn - u_innerInset * S;
  float ringIn = smoothstep(0.0, 2.5 * S, dIn);
  float ringCore = exp(-abs(dRing) / (1.5 * S * wrap * rimW)) * ringIn;
  float ringBloom = exp(-max(dRing, 0.0) / (5.5 * S * rimW)) * inGate;
  float ringHaze = exp(-max(dRing, 0.0) / (12.0 * S * rimW)) * inGate;
  /* Two tints for the inward side, both deeper than the outer palette: a pale
     hue composited over a near-white panel is mathematically invisible (it can
     only pull the pixel down a few levels), which is why the spill used to wash
     out to a colourless rectangle while the rim alone stayed tinted. Raising
     the saturation is what makes it read as coloured light on a bright panel. */
  vec3 cIn = pow(mix(palette(hue), vec3(1.0), 0.02), vec3(1.55)) * 0.95;
  vec3 cInWide = cIn * cIn * 1.10;

  /* Travelling luminance waves: this is what keeps a long turn alive
     without ever looking like a rotating rainbow. */
  /* Brightness must not depend on the geometry. This used to be
     0.76 + 0.24 * sin(... + 2.4 * n1): n1 is sampled from arc01, so any
     resize (maximise, restore, un-maximising a fullscreen window while
     dragging it) shifted the wave's phase by up to 2.4 rad and the band jumped
     to nearly twice its brightness, then drifted back as the noise moved -the
     "bright for a second after every mode change" bug. The wave now runs on the
     perimeter coordinate alone with a small amplitude, and the noise only
     drives the hue, where a shift is a colour change rather than a flash. */
  float wave = 0.94 + 0.06 * energy * sin(TAU * (arc01 * 3.0 - t * 0.045 * flowRate));
  /* The drum modulation used to carry 1.7 * n2, and n2 is sampled from arc01,
     so every resize stepped the whole glow by up to 7%. Time alone is enough. */
  float drum = 0.93 + 0.07 * sin(t * 0.55 * flowRate + 1.7);

  float innerGain = u_inner2 * u_innerGain;
  float aCore = core * wave * 1.9;
  /* Far field only: a little grain. A smooth, low-alpha sheet running along a
     straight edge reads as a translucent rectangle no matter how faint it is;
     scattered light does not. The band itself stays perfectly clean, because the
     grain fades in only past a few px. */
  float grain = 0.78 + 0.44 * vnoise(p * 0.10 + vec2(t * 0.030, t * 0.021));
  float grained = mix(1.0, grain, smoothstep(5.0 * S, 16.0 * S, dOut));
  float aOut = outer * wave * 0.54 * grained;
  /* Fade the wide haze where the canvas ends, or the cut-off haze reads as a
     grey square. Only the haze: the rim itself must reach full strength *at*
     the canvas edge, because on a monitor-filling window the visible edge sits
     exactly there and the light is supposed to hug it. Fading the whole result
     instead left the bottom ribbon hanging a few dozen px above the border. */
  vec2 dCanvas = min(gl_FragCoord.xy, u_res - gl_FragCoord.xy);
  float hazeFade = smoothstep(0.0, 20.0 * S, min(dCanvas.x, dCanvas.y));
  /* Slightly stronger than the old sheet: the compaction removed its far
     half, and the near field has to keep the same presence. */
  float aAmb = amb * 0.16 * hazeFade * grained;
  /* Thinner and a touch softer than the outer rim, and carried by its own tints
     so the spill keeps the hue all the way into the panel. */
  float aRim = ringCore * wave * 1.62;
  float aSpill = ringBloom * wave * 0.72 + ringHaze * 0.10 * hazeFade;
  float aIn = innerGain * (aRim + aSpill);
  vec3 cInMix = (cIn * aRim + cInWide * aSpill) / max(aRim + aSpill, 1e-5);

  /* The outer loop and the inner one gate separately: everything outside the
     ring follows the outer tail, the inward spill follows the inner one. One
     shared gate meant a short outer tail also cut the inner glow short, so the
     two controls could never disagree.
     Gated after each side's own shoulder, not before: gating a sum and then
     compressing it lets the compression put a tenth of a bright rim back up to
     something the eye reads as lit. At the head both dwells are 1, so the lit
     part is the old look untouched. */
  float alphaOut = aCore + aOut + aAmb;
  vec3 cOutMix = (cCore * aCore + cOut * aOut + cAmb * aAmb) / max(alphaOut, 1e-5);
  float shoulderOut = 1.0 - exp(-alphaOut * 1.85);   // soft shoulder, never clips
  float shoulderIn = 1.0 - exp(-aIn * 1.85);
  /* Un-gated, for the wake sweep to restore behind its front. */
  float alphaBand = 1.0 - exp(-(alphaOut + aIn) * 1.85);
  float wOut = shoulderOut * mix(1.0, dwell, u_comet);
  float wIn = shoulderIn * mix(1.0, dwellIn, u_comet);
  float alphaG = wOut + wIn;
  vec3 rgb = (cOutMix * wOut + cInMix * wIn) / max(alphaG, 1e-5);
  float alpha = min(alphaG, 1.0);
  /* The sweep lights the band the rim and the haze already describe - it
     restores the un-gated band behind its front instead of adding a flat sheet
     of colour on top. That old sheet was uniform over everything it covered,
     i.e. a rectangle by construction, and it read as one no matter how its
     colour was chosen. Only the leading edge is pulled towards white; the body
     of the sweep is the ordinary rim at full strength. */
  float wakeK = clamp(wake, 0.0, 1.0);
  alpha = mix(alpha, alphaBand, wakeK);
  rgb = mix(rgb, mix(cOut, vec3(1.0), 0.45 * front), clamp(wake * 0.7, 0.0, 0.5));
  /* Nothing may be left at the canvas boundary: the long inward tail is wide
     enough to still carry ~2% alpha where the canvas stops, and that step is
     what read as a translucent rectangle floating just inside the band. The
     outline always sits 40 px inside the canvas, so a 12 px fade at the edge
     cannot touch the rim itself. */
  alpha *= smoothstep(0.0, 12.0 * S, min(dCanvas.x, dCanvas.y));
  alpha *= u_alpha * drum * u_intensity * rimG;
  alpha = clamp(alpha, 0.0, 1.0);

  float dither = (hash21(gl_FragCoord.xy + fract(t) * 113.7) - 0.5) * (1.4 / 255.0);
  alpha = clamp(alpha + dither, 0.0, 1.0);

  outColor = vec4(rgb * alpha, alpha);
}`;

  /* ------------------------------------------------------------- webgl  */
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    desynchronized: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });

  function report(payload) {
    try {
      window.glowBridge?.metric?.({ ...payload, gl: gl ? 'webgl2' : 'none' });
    } catch (error) {
      /* metrics are advisory */
    }
  }

  if (!gl) {
    console.error('edge-glow: WebGL2 unavailable');
    window.glowBridge?.ready?.({ dpr: window.devicePixelRatio || 1, gl: 'none' });
    return;
  }

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`edge-glow shader: ${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  }

  let program;
  try {
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`edge-glow link: ${gl.getProgramInfoLog(program)}`);
    }
  } catch (error) {
    console.error(String(error));
    window.glowBridge?.ready?.({ dpr: window.devicePixelRatio || 1, gl: 'error' });
    return;
  }

  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  gl.disable(gl.BLEND);
  gl.clearColor(0, 0, 0, 0);

  const uniforms = {};
  for (const name of [
    'u_res', 'u_margin', 'u_clip', 'u_radius', 'u_time', 'u_alpha', 'u_energy',
    'u_scale', 'u_intensity', 'u_flow', 'u_cycles', 'u_sat',
    'u_comet', 'u_tail', 'u_tailIn', 'u_phase',
  'u_wakeAt', 'u_wakeDur',
  'u_modeWidth', 'u_modeGain',
    'u_inner2', 'u_innerWidth', 'u_innerGain', 'u_innerInset',
  ]) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }

  /* ------------------------------------------------------------- state  */
  const scene = {
    margin: 30,        // physical px
    radius: 10,        // physical px
    clip: [0, 0, 0, 0], // physical px of the frame off the monitor: l, t, r, b
    inner: 0,          // 1 = paint the inward wash (window fills its monitor)
    scale: window.devicePixelRatio || 1,
    active: false,
    energy: 0,
    paused: false,
    /* The marquee's head position in turns. Integrated here rather than read
       from the clock: a speed that varies (activity, settings) must move the
       head, not jump it, and `fract(now * speed)` teleports whenever the speed
       changes. One lap is ~13 s at the default speed. */
    phase: 0,
    lastAt: 0,
    /* Shader-clock second at which the current wake sweep started; negative
       means "no sweep pending". */
    wakeAt: -1,
  };

  function advancePhase(now) {
    if (frozen) return;
    const dt = scene.lastAt === 0 ? 0 : Math.min(0.25, Math.max(0, (now - scene.lastAt) / 1000));
    scene.lastAt = now;
    /* The head travels at the palette's own speed: the shader moves the hue by
       `u_flow * flowRate` turns per second per colour turn, so one lap at that
       rate is flowSpeed/cycles. Tying the two together keeps the colour under
       the head still instead of having the head drift across the hue bands, and
       it makes the flow-speed slider move the marquee too, which is what anyone
       dragging it expects. 0.85 is the calibration: flow 0.09 → ~13 s a lap. */
    const turns = Math.max(1, Math.round(tuning.cycles) || 1);
    const speed = (tuning.flowSpeed * 0.85) / turns;
    scene.phase = (scene.phase + dt * speed) % 1;
  }

  const fade = { value: 0, from: 0, to: 0, startedAt: 0, duration: 1 };

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }
  function easeInOutSine(t) {
    return 0.5 - 0.5 * Math.cos(Math.PI * t);
  }
  /* Light coming up should not snap: smootherstep starts slower than an
     ease-out, so the first 150ms read as a dim glow arriving. */
  function smootherstep(t) {
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  function retarget(target, now) {
    const to = target ? 1 : 0;
    if (fade.to === to && fade.value === to) return;
    fade.from = fade.value;
    fade.to = to;
    fade.startedAt = now;
    fade.duration = to === 1 ? tuning.fadeInMs : tuning.fadeOutMs;
  }

  function stepFade(now) {
    const elapsed = now - fade.startedAt;
    const raw = fade.duration <= 0 ? 1 : Math.min(1, Math.max(0, elapsed / fade.duration));
    const eased = fade.to === 1 ? smootherstep(raw) : easeInOutSine(raw);
    fade.value = fade.from + (fade.to - fade.from) * eased;
    if (raw >= 1) fade.value = fade.to;
    return fade.value;
  }

  let width = 0;
  let height = 0;

  function syncSize() {
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = Math.max(1, Math.round(window.innerWidth));
    const cssHeight = Math.max(1, Math.round(window.innerHeight));
    const nextW = Math.round(cssWidth * dpr);
    const nextH = Math.round(cssHeight * dpr);
    if (nextW !== width || nextH !== height) {
      width = nextW;
      height = nextH;
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
      released = false;
    }
    scene.scale = dpr;
  }

  const clock = { start: performance.now() };
  /* Offline capture (tools/frames.js) freezes the clock and the head so a
     screenshot is a chosen frame instead of a race. Nothing in the plugin path
     ever sets this; the bridge command `{t:'test'}` is the only way in. */
  let frozen = false;
  let frozenTime = 0;

  /* Alpha readback across the top edge, in physical px from the frame line.
     Screenshots prove the compositor works but cannot tell which millimetre of
     the band carries how much light; this can. */
  let probeDue = false;
  let lastProbe = null;
  const PROBE_OFFSETS = [-20, -12, -6, -2, 0, 2, 6, 12, 20, 30];
  /* Three columns along the top edge, far field only: proves the halo's reach
     varies along the perimeter instead of ending on one straight line. */
  const TAIL_OFFSETS = [-30, -24, -18, -12, -6];
  const probePixel = new Uint8Array(4);

  function probeColumn(fx, offsets) {
    const out = [];
    const x = Math.max(0, Math.min(width - 1, Math.round(width * fx)));
    for (const d of offsets) {
      const y = height - 1 - Math.round(scene.margin * scene.scale + d * scene.scale);
      if (y < 0 || y >= height) {
        out.push(-1);
        continue;
      }
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, probePixel);
      out.push(Math.round((probePixel[3] / 255) * 100) / 100);
    }
    return out;
  }

  function readProbe() {
    return probeColumn(0.5, PROBE_OFFSETS);
  }

  function render(now) {
    if (width === 0 || height === 0) return;
    const seconds = frozen ? frozenTime : (now - clock.start) / 1000;
    /* The full-viewport triangle writes every pixel and blending is off, so a
       clear before drawing was a second full-canvas write per frame. Only the
       idle path needs it, to erase the last visible frame. */
    if (fade.value <= 0.001) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.uniform2f(uniforms.u_res, width, height);
    gl.uniform1f(uniforms.u_margin, scene.margin * scene.scale);
    gl.uniform4f(uniforms.u_clip, scene.clip[0], scene.clip[1], scene.clip[2], scene.clip[3]);
    gl.uniform1f(uniforms.u_radius, scene.radius * scene.scale);
    gl.uniform1f(uniforms.u_time, seconds);
    gl.uniform1f(uniforms.u_alpha, fade.value);
    gl.uniform1f(uniforms.u_energy, tuning.energy);
    gl.uniform1f(uniforms.u_scale, scene.scale);
    gl.uniform1f(uniforms.u_intensity, tuning.intensity);
    gl.uniform1f(uniforms.u_flow, tuning.flowSpeed);
    gl.uniform1f(uniforms.u_cycles, tuning.cycles);
    gl.uniform1f(uniforms.u_sat, tuning.saturation);
    advancePhase(now);
    gl.uniform1f(uniforms.u_comet, tuning.comet === 0 ? 0 : 1);
    gl.uniform1f(uniforms.u_tail, tuning.tail);
    gl.uniform1f(uniforms.u_tailIn, tuning.tailInner);
    gl.uniform1f(uniforms.u_phase, scene.phase);
    gl.uniform1f(uniforms.u_wakeAt, scene.wakeAt);
    gl.uniform1f(uniforms.u_wakeDur, Math.max(0.001, (tuning.wakeSweep || 0) / 1000));
    gl.uniform2f(uniforms.u_modeWidth, tuning.fullWidth === undefined ? 1 : tuning.fullWidth, tuning.winWidth === undefined ? 1 : tuning.winWidth);
    gl.uniform2f(uniforms.u_modeGain, tuning.fullGain === undefined ? 1 : tuning.fullGain, tuning.winGain === undefined ? 1 : tuning.winGain);
    /* Geometry decides: the host turns the inward wash on only when the window
       actually fills its monitor (a forced `innerBand: true/false` wins). */
    gl.uniform1f(uniforms.u_inner2, scene.inner > 0.5 ? 1 : 0);
    gl.uniform1f(uniforms.u_innerWidth, tuning.innerWidth);
    gl.uniform1f(uniforms.u_innerGain, tuning.innerGain);
    gl.uniform1f(uniforms.u_innerInset, tuning.innerInset);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (probeDue) {
      probeDue = false;
      lastProbe = readProbe();
    }
  }

  /* ---------------------------------------------------------- main loop */
  let rafId = 0;
  let frames = 0;
  let fpsAt = 0;
  let fps = 0;
  /* Deadline pacing rather than a "skip when too soon" gate. The gate drew
     every third vsync on a 144 Hz panel (48 fps); a running deadline averages
     the requested 60 fps however the panel's refresh divides into it. */
  const FRAME_BUDGET_MS = 1000 / 60;
  let nextPaintAt = 0;

  function shouldRun() {
    /* A frozen scene is a still: the test hook already painted its frame, and
       letting the loop run on repaints it at live time before the capture
       lands, which made every --wake/--times value look identical. */
    if (frozen) return false;
    if (scene.paused) return false;
    /* `document.visibilityState` is deliberately not consulted here. The host
       hides the overlay window with ShowWindow(SW_HIDE), and Chromium can leave
       the page marked hidden afterwards — the flag then latched the loop off and
       a minimised-and-restored window stayed dark until the host restarted the
       helper. The pause command is the authoritative "stop" now; visibility is
       only a hint that wakes the loop. */
    if (fade.value > 0.001) return true;
    return fade.to === 1;
  }

  function loop(now) {
    rafId = 0;
    if (now + 0.5 < nextPaintAt) {
      rafId = requestAnimationFrame(loop);
      return;
    }
    /* Advance by one budget, but never more than one frame behind: a loop that
       was asleep must not replay a burst of catch-up frames. */
    const target = (nextPaintAt > now ? nextPaintAt : now) + FRAME_BUDGET_MS;
    nextPaintAt = target - now > FRAME_BUDGET_MS * 2 ? now + FRAME_BUDGET_MS : target;
    syncSize();
    const value = stepFade(now);
    const wantReport = fpsAt !== 0 && now - fpsAt >= 2000;
    /* Alpha readback stalls the pipeline (one flush per pixel), so it is opt-in
       telemetry: `verbose` in the settings page, never in normal use. */
    probeDue = wantReport && tuning.probe === 1;
    render(now);
    frames += 1;
    if (fpsAt === 0) fpsAt = now;
    else if (wantReport) {
      fps = Math.round((frames * 1000) / (now - fpsAt));
      frames = 0;
      fpsAt = now;
      report({
        fps,
        alpha: Math.round(value * 1000) / 1000,
        energy: Math.round(tuning.energy * 100) / 100,
        ...(tuning.probe === 1
          ? {
              probe: lastProbe,
              probeTail: probeColumn(0.18, TAIL_OFFSETS),
              probeTailMid: probeColumn(0.5, TAIL_OFFSETS),
              probeTailRight: probeColumn(0.82, TAIL_OFFSETS),
            }
          : {}),
      });
    }
    if (shouldRun()) rafId = requestAnimationFrame(loop);
    else {
      /* Fully faded out: stop the compositor work entirely. */
      releaseSurface();
    }
  }

  /** Drop the drawing buffer while nothing is drawn (frees GPU memory). */
  let released = false;

  function releaseSurface() {
    if (released || width === 0) return;
    released = true;
    canvas.width = 1;
    canvas.height = 1;
    width = 0;
    height = 0;
  }

  function kick() {
    if (rafId !== 0) return;
    if (!shouldRun()) {
      /* Even when we stop immediately, paint the (empty) frame once so a
         stale glow never survives a hide. */
      fade.value = stepFade(performance.now());
      render(performance.now());
      return;
    }
    rafId = requestAnimationFrame(loop);
  }

  /* -------------------------------------------------------- host bridge */
  function applyMessage(message) {
    if (!message || typeof message !== 'object') return;
    switch (message.t) {
      case 'geometry':
        scene.margin = Number(message.margin) || 0;
        scene.radius = Number(message.radius) || 0;
        if (Array.isArray(message.clip)) {
          scene.clip = [0, 1, 2, 3].map((i) => Number(message.clip[i]) || 0);
        }
        /* The host decides whether the inward half exists: only a window that
           fills its monitor gets one (see layer.js). */
        scene.inner = Number(message.inner) > 0.5 ? 1 : 0;
        syncSize();
        kick();
        break;
      case 'state': {
        const next = message.active === true;
        scene.active = next;
        /* A pause asked for by `hideOverlay` must not survive the next turn:
           the host shows the window again and only sends `state`. */
        scene.paused = false;
        retarget(next, performance.now());
        kick();
        break;
      }
      case 'pause':
        scene.paused = message.paused === true;
        if (scene.paused) {
          fade.value = 0;
          fade.to = 0;
          fade.from = 0;
          render(performance.now());
        } else {
          retarget(scene.active, performance.now());
        }
        kick();
        break;
      case 'config': {
        const config = message.config || {};
        for (const key of Object.keys(DEFAULTS)) {
          if (typeof config[key] === 'number' && Number.isFinite(config[key])) {
            tuning[key] = config[key];
          }
        }
        kick();
        break;
      }
      case 'wake': {
        /* Stamp the sweep in the shader's own clock (u_time), which starts at
           zero on load rather than at performance.now(). */
        scene.wakeAt = frozen ? frozenTime : (performance.now() - clock.start) / 1000;
        if (!(tuning.wakeSweep > 20)) scene.wakeAt = -1;
        kick();
        break;
      }
      case 'test': {
        frozen = true;
        if (Number.isFinite(Number(message.time))) frozenTime = Number(message.time);
        if (Number.isFinite(Number(message.phase))) {
          scene.phase = ((Number(message.phase) % 1) + 1) % 1;
        } else {
          /* No explicit head position: follow the rate the loop would have
             integrated, so a capture at t has the head where t would put it. */
          const turns = Math.max(1, Math.round(tuning.cycles) || 1);
          scene.phase = (frozenTime * tuning.flowSpeed * 0.85 / turns) % 1;
        }
        if (Number.isFinite(Number(message.alpha))) {
          fade.value = Math.max(0, Math.min(1, Number(message.alpha)));
          fade.from = fade.value;
          fade.to = fade.value;
        }
        /* `wake` is the sweep's age in seconds at this frame: 0 is the instant
           the host pinged, so a capture can ask for the head of the wipe, the
           middle of it, and the settle. */
        if (Number.isFinite(Number(message.wake))) {
          scene.wakeAt = frozenTime - Math.max(0, Number(message.wake));
        } else if (message.wake === false) {
          scene.wakeAt = -1;
        }
        console.log('[wake] in=' + message.wake + ' wakeAt=' + scene.wakeAt + ' frozenTime=' + frozenTime + ' dur=' + (tuning.wakeSweep || 0) / 1000);
        scene.active = true;
        syncSize();
        render(performance.now());
        report({
          test: true,
          phase: Math.round(scene.phase * 1000) / 1000,
          alpha: Math.round(fade.value * 1000) / 1000,
          comet: tuning.comet === 0 ? 0 : 1,
      tail: tuning.tail,
      tailInner: tuning.tailInner,
        });
        break;
      }
      default:
        break;
    }
  }

  window.glowBridge?.on?.(applyMessage);

  window.addEventListener('resize', () => {
    syncSize();
    kick();
  });
  document.addEventListener('visibilitychange', kick);

  /* A lost context would otherwise leave a black window that the host keeps
     showing: report it and let the helper be replaced. */
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault();
      scene.paused = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.glowBridge?.error?.({ message: 'webgl context lost', detail: 'webglcontextlost' });
    },
    false,
  );

  /* Safety net: while the light is supposed to be on, wake the loop up every
     few seconds. A compositor that stalls rAF (occlusion, a dropped surface)
     would otherwise leave the window dark until the next state change. */
  setInterval(() => {
    if (fade.to === 1 && !scene.paused) kick();
  }, 3000);

  syncSize();
  fade.value = 0;
  render(performance.now());
  window.glowBridge?.ready?.({ dpr: window.devicePixelRatio || 1, gl: 'webgl2', margin: scene.margin });
})();
