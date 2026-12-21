/**
 * Configuration surface for dsh-edge-glow.
 *
 * Every visual and timing number the requirement calls "adjustable" lives here,
 * so tuning the glow never means touching the renderer or the layer.
 */

export const DEFAULTS = {
  enabled: true,

  /** Canvas padding around the window frame, in DIP. Bounds the outer bloom. */
  margin: 40,
  /** Corner radius in DIP; `null` follows the window's DWM radius. */
  radius: null,

  /* visual intensity */
  intensity: 1,
  energy: 1,
  saturation: 1,

  /* motion */
  flowSpeed: 0.09,
  /* Rounded to a whole turn by the shader: a fractional count leaves a colour
     step where the perimeter wraps (the old 1.15 default showed up as a hard
     seam near the top-left corner). */
  cycles: 1,

  /* The marquee. On, one bright head travels the loop and the light behind it
     fades out; the rest of the rim is dark rather than a dim lit frame. Off
     brings the old uniformly lit ring back, palette and all. */
  comet: true,
  /** How much of the loop the outer tail covers, 0.04..1. At 1 the whole
      perimeter behind the head stays lit at some level (a very long comet);
      0.04 leaves a lone dot. */
  tail: 0.45,
  /** The same for the inner loop's inward spill. The two loops fade
      independently, so a long outer tail can sit on a short inner one. */
  tailInner: 0.45,

  /* A window that fills its monitor gets the same ribbon mirrored inward (the
     outer half is off-screen there). Ordinary windows keep the light on the
     outside of the frame only. */
  innerBand: 'auto',
  /** Inner ribbon width, relative to the outer one. 1.15 = a slightly wider spread. */
  innerWidth: 0.6,
  /** Inner ribbon brightness, relative to the outer one. 1 = equally bright. */
  innerGain: 1.05,
  /** Inner ribbon offset from the outline, in CSS px: keeps its core fully
      visible instead of being cut in half by the monitor edge. */
  innerInset: 2,

  /* The same rim on two different stages: a monitor-filling window shows it
     from the inside, an ordinary window from the outside. Width and brightness
     are the two things that genuinely have to differ between them; colour and
     speed stay shared so the light still reads as one ribbon. */
  /** Rim width while the window fills its monitor, relative to the tuned default. */
  fullWidth: 1,
  /** Rim brightness in that mode, relative to the tuned default. */
  fullGain: 1,
  /** Rim width on an ordinary (non-filling) window. */
  winWidth: 1,
  /** Rim brightness on an ordinary window. */
  winGain: 1,

  /* fades, ms */
  fadeInMs: 520,
  fadeOutMs: 660,
  /* One lap of the wake sweep, ms: the light is drawn round the frame when a
     turn starts instead of the whole rim fading in at once. 0 turns it off. */
  wakeSweep: 500,

  /* tracking cadence, ms */
  idlePollMs: 260,
  busyPollMs: 56,

  /* lifecycle */
  helperLazy: true,
  /* Keep the rim on the part of the frame that is on a display, so a
     maximised window still glows along the screen edge instead of hiding
     its ribbon in the 8 DIP of invisible border DWM adds on every side. */
  clipToScreen: true,
  keepAliveMs: 45000,
  noSandbox: true,
  electronPath: '',
  /* Writes a small rolling log to `$DSH_HOME/dsh-edge-glow/glow.log`; on by
     default so a silent runtime failure is diagnosable after the fact. */
  log: true,
  /* Verbose goes one step further: per-frame telemetry ("fps=60 alpha=1") and
     event chatter land in the log too. Off by default, because those lines are
     only interesting while chasing a bug. */
  verbose: false,
};

const NUMBERS = {
  margin: [8, 80],
  intensity: [0.1, 3],
  energy: [0.1, 3],
  saturation: [0, 2],
  flowSpeed: [0, 2],
  /* Whole turns only: the shader rounds anyway, so 0.4–0.74 used to be a dead
     zone that behaved exactly like 1. */
  cycles: [1, 8],
  /* At 1 the whole perimeter stays lit, dimming from the head to the tail's
     own end, so there is no upper bound short of the full loop. */
  tail: [0.04, 1],
  tailInner: [0.04, 1],
  innerWidth: [0.3, 2.5],
  innerGain: [0, 2],
  innerInset: [0, 12],
  fullWidth: [0.4, 2.6],
  fullGain: [0.2, 2.2],
  winWidth: [0.4, 2.6],
  winGain: [0.2, 2.2],
  fadeInMs: [120, 4000],
  fadeOutMs: [120, 4000],
  wakeSweep: [0, 1500],
  idlePollMs: [80, 2000],
  busyPollMs: [16, 1000],
  keepAliveMs: [0, 600000],
};

function num(value, fallback, range) {
  /* Number(null) and Number('') are 0, which used to pin any malformed field to
     its minimum instead of falling back to the default. */
  if (value === undefined || value === null || value === '' || typeof value === 'boolean' || Array.isArray(value)) {
    return fallback;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const [lo, hi] = range;
  return Math.min(hi, Math.max(lo, n));
}

function bool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return !/^(0|false|no|off)$/i.test(value.trim());
  return !!value;
}

/**
 * `auto` (the default), forced on, or forced off.
 *
 * The inward glow only makes sense when the window fills its monitor: there the
 * rim sits on the screen edge and the light has to spill inward to be seen at
 * all. On a normal window the outer bloom already reads as a lit edge, so the
 * host decides per frame and this value is only the override.
 */
function tri(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'auto') return 'auto';
    return !/^(0|false|no|off)$/.test(text);
  }
  return !!value;
}

/** Merge user config over the defaults and clamp every number. */
export function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULTS };
  for (const [key, [lo, hi]] of Object.entries(NUMBERS)) {
    out[key] = Math.min(hi, Math.max(lo, num(input[key], DEFAULTS[key], [lo, hi])));
  }
  out.radius =
    input.radius === null ||
    input.radius === undefined ||
    input.radius === 'auto' ||
    Number(input.radius) < 0
      ? null
      : num(input.radius, null, [0, 40]);
  /* Keep-alive shorter than the fade-out used to cut the fade in half: the
     helper was killed while the rim was still dimming. */
  out.keepAliveMs = Math.max(out.keepAliveMs, out.fadeOutMs + 250);
  out.enabled = bool(input.enabled, DEFAULTS.enabled);
  out.innerBand = tri(input.innerBand, tri(input.innerRing, DEFAULTS.innerBand));
  out.helperLazy = bool(input.helperLazy, DEFAULTS.helperLazy);
  out.clipToScreen = bool(input.clipToScreen, DEFAULTS.clipToScreen);
  out.noSandbox = bool(input.noSandbox, DEFAULTS.noSandbox);
  out.log = bool(input.log, DEFAULTS.log);
  out.verbose = bool(input.verbose, DEFAULTS.verbose);
  out.comet = bool(input.comet, DEFAULTS.comet);
  out.electronPath = typeof input.electronPath === 'string' ? input.electronPath : '';
  return out;
}

/** The renderer's movable knobs, forwarded on every geometry update. */
export function rendererConfig(config) {
  return {
    intensity: config.intensity,
    energy: config.energy,
    saturation: config.saturation,
    flowSpeed: config.flowSpeed,
    cycles: config.cycles,
    comet: config.comet ? 1 : 0,
    tail: config.tail,
    tailInner: config.tailInner,
    /* 'auto' is resolved per frame from the window geometry, so it is not a
       number here: only a forced true/false turns into one. */
    innerBand: config.innerBand === 'auto' ? -1 : config.innerBand ? 1 : 0,
    innerWidth: config.innerWidth,
    innerGain: config.innerGain,
    innerInset: config.innerInset,
    fullWidth: config.fullWidth,
    fullGain: config.fullGain,
    winWidth: config.winWidth,
    winGain: config.winGain,
    fadeInMs: config.fadeInMs,
    fadeOutMs: config.fadeOutMs,
    wakeSweep: config.wakeSweep,
    /* Pixel readback is a dev aid, not a feature: it stalls the pipeline. */
    probe: config.verbose ? 1 : 0,
  };
}

/* ------------------------------------------------------------------ settings
 *
 * The description table for the「跑马灯」settings page. It is the single source
 * of truth for the page: the Client half renders whatever comes out of
 * `/api/edge-glow/settings`, so a new knob is added here once — label, help
 * text and control both follow.
 *
 * `label`/`hint` carry both languages; the page picks one from the document
 * language. `min`/`max`/`step` must stay inside what `NUMBERS` clamps to.
 */

const L = (zh, en) => ({ zh, en });

export const SETTINGS_GROUPS = [
  {
    key: 'look',
    title: L('外观', 'Look'),
    note: L(
      '这一组决定光“有多亮、有多艳”。改动立即作用于正在跑的光带。',
      'How bright and how saturated the ribbon is. Changes apply to the light that is already running.',
    ),
    fields: [
      {
        key: 'enabled',
        kind: 'switch',
        label: L('启用流光', 'Enable the glow'),
        hint: L(
          '关掉后立刻熄灭并释放浮层进程；不用重启 DSH 就能再打开，重新打开时会在下一次任务开始前恢复。',
          'Turns the light off immediately and releases the overlay process. No restart needed: switching it back on re-arms the layer.',
        ),
      },
      {
        key: 'intensity',
        kind: 'slider',
        min: 0.1,
        max: 3,
        step: 0.01,
        unit: '×',
        label: L('整体亮度', 'Overall intensity'),
        hint: L(
          '整条光带的亮度倍数。1 是当前基准；1.6 以上高光开始发白、颜色层次变平，低于 0.6 在亮色界面上几乎看不见。',
          'Brightness multiplier for the whole ribbon. 1 is the tuned default; above 1.6 the core washes out to white and the colour layers flatten.',
        ),
      },
      {
        key: 'energy',
        kind: 'slider',
        min: 0.1,
        max: 3,
        step: 0.01,
        unit: '×',
        label: L('流动活跃度', 'Motion energy'),
        hint: L(
          '色带的“活泼程度”：越大颜色跑得越快、沿边起伏越明显。1 是调好的基准（默认效果）；0.5 以下几乎静止，2 以上开始显躁，长时间盯着建议不超过 1.5。',
          'How alive the ribbon is: higher makes the colours travel faster and the travelling pulse deeper. 1 reproduces the tuned look; below 0.5 it nearly freezes, above 2 it starts to feel restless.',
        ),
      },
      {
        key: 'saturation',
        kind: 'slider',
        min: 0,
        max: 2,
        step: 0.01,
        unit: '',
        label: L('色彩浓度', 'Saturation'),
        hint: L(
          '0 变成灰白，1 是 Siri 配色，1.3 以上更艳但容易出现荧光色；超过 1.6 建议同时把亮度调低。',
          '0 is grey, 1 is the Siri palette, above 1.3 the colours get loud and start looking fluorescent.',
        ),
      },
    ],
  },
  {
    key: 'motion',
    title: L('流动', 'Motion'),
    note: L(
      '决定色带沿着窗口轮廓跑多快、铺几轮。两项目前都是“舒缓”调法，调快会立刻变味成 RGB 灯条。',
      'How fast the ribbon travels and how many colour turns the outline carries. Values tuned for calm; making them fast turns the effect into an RGB strip.',
    ),
    fields: [
      {
        key: 'flowSpeed',
        kind: 'slider',
        min: 0,
        max: 2,
        step: 0.005,
        unit: '',
        label: L('流动速度', 'Flow speed'),
        hint: L(
          '每秒前进的圈数比例。0.09 约 11 秒走完一圈（当前值）；0 是静止的渐变，0.4 以上开始像游戏外设。',
          'Turns per second. 0.09 takes about 11 s for a full lap; 0 freezes the gradient, 0.4 and up reads as a gaming peripheral.',
        ),
      },
      {
        key: 'cycles',
        kind: 'slider',
        min: 1,
        max: 8,
        step: 1,
        unit: '',
        label: L('绕行圈数', 'Colour turns'),
        hint: L(
          '整条轮廓上铺几轮完整色谱，整数值。1 = 蓝图青粉走一圈；2 = 同一条边上两组色谱，颜色变化更密。取整是为了让首尾接缝处不跳色。',
          'How many full ramps wrap the outline, in whole turns. 1 = one blue/cyan/pink lap, 2 = two ramps per lap. Whole numbers keep the seam invisible.',
        ),
      },
      {
        key: 'comet',
        kind: 'switch',
        label: L('跑马灯光点', 'Comet head'),
        hint: L(
          '开：一颗亮头沿着轮廓跑，身后的光渐隐，其余部分是暗的 —— 手机那种跑马灯。关：整圈同亮，只剩颜色在流动，就是旧的观感。',
          'On: one bright head travels the outline, the light behind it fades out and the rest of the rim is dark - the phone marquee. Off: the whole rim is lit at once and only the colour moves, which is the old look.',
        ),
      },
      {
        key: 'tail',
        kind: 'slider',
        min: 0.04,
        max: 1,
        step: 0.01,
        unit: '',
        label: L('尾巴长度（外圈）', 'Tail length (outer)'),
        hint: L(
          '外圈（窗口外侧那条灯）身后拖尾占整圈的比例。0.45 = 铺开近半圈（默认）；0.04 只剩一颗孤点；1 = 整圈都亮着，只是从头部到尾端逐渐变暗。',
          'Tail coverage for the outer loop, the band outside the window. 0.45 spreads it over nearly half the frame (default); 0.04 leaves a lone dot; 1 keeps the whole perimeter lit, dimming from the head back to the tail end.',
        ),
      },
      {
        key: 'tailInner',
        kind: 'slider',
        min: 0.04,
        max: 1,
        step: 0.01,
        unit: '',
        label: L('尾巴长度（内圈）', 'Tail length (inner)'),
        hint: L(
          '内圈那条光（窗口内侧、只有全屏时出现）身后拖尾占整圈的比例，和外圈各自独立。外圈长、内圈短 = 外面拖得很长，里面只亮头部附近；两者相同就是把整条光当一条整体跑。',
          'Tail coverage for the inner loop, the band inside a monitor-filling window - independent of the outer one. Long outer with a short inner leaves a long wake outside while only the head lights the inside; equal values make both halves move as one band.',
        ),
      },
    ],
  },
  {
    key: 'inner',
    title: L('内侧光带', 'Inward light'),
    note: L(
      '窗口铺满显示器时，外圈已经贴在屏幕边缘、只看得见一半，所以内侧会补一层同色光的镜像。它们是同一套光，不是第二条灯带。',
      'When the window fills the monitor the outer half of the rim falls off-screen, so the same light is mirrored inward. It is one continuous light, not a second strip.',
    ),
    fields: [
      {
        key: 'innerBand',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'select',
        options: [
          { value: 'auto', label: L('跟随窗口（推荐）', 'Follow the window') },
          { value: 'always', label: L('总是显示', 'Always') },
          { value: 'never', label: L('关闭', 'Never') },
        ],
        label: L('内侧光带出现时机', 'When the inward light appears'),
        hint: L(
          'auto：只有最大化/全屏时才亮（那时外侧光被屏幕边裁掉）；普通窗口保持只向外发光，内侧干净。always：普通窗口也内发光。never：只留外圈。',
          'auto only lights up when the window fills the monitor; a normal window keeps its light strictly outside. always adds the inward half everywhere, never removes it.',
        ),
      },
      {
        key: 'innerWidth',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'slider',
        min: 0.3,
        max: 2.5,
        step: 0.05,
        unit: '×',
        label: L('内侧光带宽', 'Inward width'),
        hint: L(
          '相对外圈半宽的倍数。0.5 以下收成一条细线，1.5 以上会糊到内容边缘；当前 0.6 刚好是不成“灯带”的宽度。',
          'Spread relative to the outer half-width. Below 0.5 it collapses into a line, above 1.5 it smears over the content edges.',
        ),
      },
      {
        key: 'innerGain',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'slider',
        min: 0,
        max: 2,
        step: 0.01,
        unit: '×',
        label: L('内侧光带强度', 'Inward strength'),
        hint: L(
          '内侧光的亮度倍数。0 = 内侧完全熄灭只留外圈；1 = 与外圈同亮；超过 1.4 内侧会比外圈更抢眼。',
          'Brightness of the inward half. 0 leaves only the outer rim, 1 matches it, above 1.4 the inside becomes the brighter side.',
        ),
      },
      {
        key: 'innerInset',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'slider',
        min: 0,
        max: 12,
        step: 0.5,
        unit: 'px',
        label: L('内侧光带内缩', 'Inward offset'),
        hint: L(
          '把内侧光带整体往窗口里推几个像素，避免它的核心正好压在屏幕边上被切掉一半。',
          'Pushes the inward light a few pixels into the window so its core is not cut in half by the screen edge.',
        ),
      },
    ],
  },
  {
    key: 'mode',
    title: L('全屏 / 窗口两套', 'Fullscreen and window'),
    note: L(
      '同一道光，舞台不同：窗口铺满显示器时是从内侧看它，普通窗口是从外侧看它。宽度和亮度这两件最见差别的事各存一套，颜色和速度仍然共用，所以看起来还是同一条光带。',
      'One light on two stages: a monitor-filling window shows it from inside, an ordinary window from outside. Width and brightness - the two things that genuinely differ - are stored per mode; colour and speed stay shared so it still reads as one ribbon.',
    ),
    fields: [
      {
        key: 'fullWidth',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'slider',
        min: 0.4,
        max: 2.6,
        step: 0.05,
        unit: '×',
        label: L('全屏：圈宽', 'Fullscreen: width'),
        hint: L(
          '窗口铺满显示器时的光带宽度倍数。1 = 出厂调好的宽度；调大更厚更亮，调小收成一条细线。',
          'Rim width while the window fills its monitor. 1 is the tuned default; higher is thicker, lower closes down to a line.',
        ),
      },
      {
        key: 'fullGain',
        badge: L('铺满显示器时', 'Filling only'),
        kind: 'slider',
        min: 0.2,
        max: 2.2,
        step: 0.05,
        unit: '×',
        label: L('全屏：亮度', 'Fullscreen: brightness'),
        hint: L(
          '同一模式下的整体亮度倍数，与圈宽分开调：光带可以又宽又淡，也可以又窄又亮。',
          'Overall brightness in that mode, independent of width: wide and faint, or narrow and bright.',
        ),
      },
      {
        key: 'winWidth',
        badge: L('普通窗口时', 'Windowed'),
        kind: 'slider',
        min: 0.4,
        max: 2.6,
        step: 0.05,
        unit: '×',
        label: L('窗口：圈宽', 'Window: width'),
        hint: L(
          '普通（未铺满显示器）窗口下的光带宽度倍数。窗口小的时候同样的像素宽度看起来更粗，所以这里通常比全屏略小。',
          'Rim width on an ordinary window. The same pixel width looks thicker on a smaller frame, so this usually sits below the fullscreen value.',
        ),
      },
      {
        key: 'winGain',
        badge: L('普通窗口时', 'Windowed'),
        kind: 'slider',
        min: 0.2,
        max: 2.2,
        step: 0.05,
        unit: '×',
        label: L('窗口：亮度', 'Window: brightness'),
        hint: L(
          '普通窗口下的整体亮度倍数。窗口浮在桌面或别的应用上，光要压过背景但不能抢内容。',
          'Overall brightness on an ordinary window: it floats over the desktop and other apps, so it has to hold against the background without competing with the content.',
        ),
      },
    ],
  },
  {
    key: 'fade',
    title: L('明暗过渡', 'Fades'),
    note: L(
      '任务的开始与结束都应该是“亮起来 / 暗下去”，不是“打开 / 关闭”。',
      'A task should light up and die down, never switch on and off.',
    ),
    fields: [
      {
        key: 'fadeInMs',
        kind: 'slider',
        min: 120,
        max: 4000,
        step: 10,
        unit: 'ms',
        label: L('渐入时长', 'Fade in'),
        hint: L(
          '从没光到全亮的时间。低于 200ms 会显得很硬；520ms 是当前值，和“吸气”差不多。',
          'Time from dark to full light. Under 200 ms the entry feels abrupt; 520 ms is the tuned value.',
        ),
      },
      {
        key: 'fadeOutMs',
        kind: 'slider',
        min: 120,
        max: 4000,
        step: 10,
        unit: 'ms',
        label: L('渐出时长', 'Fade out'),
        hint: L(
          '从全亮到熄灭的时间。低于 300ms 会像被一刀切断；660ms 是当前值。',
          'Time from full light to dark. Under 300 ms it looks cut off; 660 ms is the tuned value.',
        ),
      },
      {
        key: 'wakeSweep',
        kind: 'slider',
        min: 0,
        max: 1500,
        step: 50,
        unit: 'ms',
        label: L('点亮扫过', 'Wake sweep'),
        hint: L(
          '任务开始时，光沿边框跑一圈把灯带点亮，再回落成常态，一圈用的时间。0 = 整圈一起亮（旧行为）。',
          'One lap of the wake sweep: the light is drawn round the frame when a turn starts, then settles. 0 = the old whole-rim fade.',
        ),
      },
    ],
  },
  {
    key: 'fit',
    title: L('贴合窗口', 'Window fit'),
    note: L(
      '浮层永远比 DSH 窗口大一圈（光要能漫到窗口外），这几项决定它大多少、怎么贴住边和圆角。',
      'The overlay is always a ring wider than the window so the light can bleed outside. These values control how much and how it meets the edges.',
    ),
    fields: [
      {
        key: 'margin',
        kind: 'slider',
        min: 8,
        max: 80,
        step: 1,
        unit: 'px',
        label: L('外扩画布', 'Outer margin'),
        hint: L(
          '浮层每边比窗口多铺的像素，决定外发光能漫多远。变小会更贴边（也更“硬”），变大更柔和但吃更多合成开销。',
          'Pixels the canvas adds on every side. Smaller hugs the frame harder, larger softens the bloom at a higher compositing cost.',
        ),
      },
      {
        key: 'radius',
        kind: 'slider',
        min: -1,
        max: 40,
        step: 1,
        unit: 'px',
        label: L('圆角半径', 'Corner radius'),
        hint: L(
          '-1 跟随窗口自身的 DWM 圆角（默认，唯一不会在圆角处露出直角的选法）；0 是直角；其他值为固定像素。',
          '-1 follows the window\'s own DWM radius (the only setting that never leaves a square corner); 0 forces square corners.',
        ),
      },
      {
        key: 'clipToScreen',
        badge: L('仅最大化', 'Maximised'),
        kind: 'switch',
        label: L('铺满时裁到可见轮廓', 'Clip when filling the monitor'),
        hint: L(
          '最大化/全屏时把光带裁到屏幕可见范围内，让光贴着任务栏上沿停住，而不是画到屏幕外看不见。拖动窗口时不会裁剪。',
          'While maximised the ribbon is clipped to the visible screen so it stops at the taskbar instead of being drawn off-screen. Dragging never clips.',
        ),
      },
    ],
  },
  {
    key: 'perf',
    title: L('性能', 'Performance'),
    note: L(
      '光带是一个透明的 GPU 合成窗口，空闲时会被整个关掉。这几项只在排障或特殊机器上才需要动。',
      'The light is a transparent, GPU-composited window that is fully shut down while idle. Only touch these on a slow machine or while debugging.',
    ),
    fields: [
      {
        key: 'idlePollMs',
        badge: L('无画面变化', 'No visual change'),
        kind: 'slider',
        min: 80,
        max: 2000,
        step: 10,
        unit: 'ms',
        label: L('空闲轮询间隔', 'Idle poll'),
        hint: L(
          '没光时多久检查一次窗口位置（用来跟随拖动）。越大越省电，但窗口拖动时越晚跟上；光没亮时几乎不耗 CPU。',
          'How often the window position is checked while dark. Larger saves power but lags when dragging; cost is negligible while dark.',
        ),
      },
      {
        key: 'busyPollMs',
        badge: L('无画面变化', 'No visual change'),
        kind: 'slider',
        min: 16,
        max: 1000,
        step: 2,
        unit: 'ms',
        label: L('亮起时轮询间隔', 'Lit poll'),
        hint: L(
          '有光时校准位置与层级的频率。56ms（约 18fps 的位置更新）已经足够顺滑，16ms = 每帧最跟手但最费。',
          'Position/Z-order refresh while lit. 56 ms is smooth enough; 16 ms tracks every frame and costs the most.',
        ),
      },
      {
        key: 'keepAliveMs',
        badge: L('无画面变化', 'No visual change'),
        kind: 'slider',
        min: 0,
        max: 600000,
        step: 1000,
        unit: 'ms',
        label: L('浮层保活时长', 'Keep the helper warm'),
        hint: L(
          '光灭之后还把这个辅助进程留多久，方便下一轮秒亮。0 = 立刻退出，下次点亮要多等约 0.6 秒启动。',
          'How long the helper process survives after the light goes out, so the next task lights instantly. 0 exits at once and costs ~0.6 s on the next start.',
        ),
      },
      {
        key: 'helperLazy',
        badge: L('无画面变化', 'No visual change'),
        kind: 'switch',
        label: L('按需启动辅助进程', 'Lazy helper'),
        hint: L(
          '打开：熄灭超过保活时长就杀掉进程，空闲零驻留。关闭：进程常驻，切换更跟手，但桌面上会一直有一个 electron.exe。',
          'On: the process is killed after the keep-alive window, so idle costs nothing. Off: it stays resident for instant switching.',
        ),
      },
    ],
  },
  {
    key: 'diag',
    title: L('诊断', 'Diagnostics'),
    note: L(
      '日志写在 $DSH_HOME/dsh-edge-glow/glow.log（本机是 C:\\Users\\Administrator\\.dsh\\dsh-edge-glow\\glow.log）。',
      'The log lives at $DSH_HOME/dsh-edge-glow/glow.log.',
    ),
    fields: [
      {
        key: 'log',
        badge: L('无画面变化', 'No visual change'),
        kind: 'switch',
        label: L('写日志', 'Write a log'),
        hint: L(
          '记录点亮/熄灭、浮层就绪、窗口丢失这类状态变化。警告和错误无论如何都会写，所以关掉也不会让故障变成黑盒。',
          'Records light on/off, overlay readiness and lost-window transitions. Warnings and errors are always written.',
        ),
      },
      {
        key: 'verbose',
        badge: L('无画面变化', 'No visual change'),
        kind: 'switch',
        label: L('详细日志', 'Verbose log'),
        hint: L(
          '额外记录每帧 fps/alpha 和每个会话事件，只在追问题时打开，否则日志会很快滚掉。',
          'Also logs per-frame fps/alpha and every session event. Only useful while chasing a bug.',
        ),
      },
    ],
  },
];

/** Config value → the value the page shows. */
export function toSettingsValue(key, value) {
  if (key === 'innerBand') {
    if (value === 'auto') return 'auto';
    return value ? 'always' : 'never';
  }
  if (key === 'radius') return value === null || value === undefined ? -1 : value;
  return value;
}

export function toSettingsValues(config) {
  const out = {};
  for (const group of SETTINGS_GROUPS) {
    for (const field of group.fields) out[field.key] = toSettingsValue(field.key, config[field.key]);
  }
  return out;
}

/** The value the page sends → a config value `resolveConfig` understands. */
export function fromSettingsValue(key, value) {
  if (key === 'innerBand') {
    if (value === 'auto') return 'auto';
    if (value === 'always' || value === true) return true;
    if (value === 'never' || value === false) return false;
    return DEFAULTS.innerBand;
  }
  if (key === 'radius') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  }
  /* Boolean('false') is true; a switch that arrives as a string still has to
     mean off. */
  if (typeof DEFAULTS[key] === 'boolean') return bool(value, DEFAULTS[key]);
  return value;
}

/** Apply a page patch on top of a resolved config, clamped as `resolveConfig` does. */
export function applySettingsPatch(current, patch) {
  const next = { ...current };
  const input = patch && typeof patch === 'object' ? patch : {};
  for (const key of Object.keys(input)) {
    if (!(key in DEFAULTS)) continue;
    next[key] = fromSettingsValue(key, input[key]);
  }
  return resolveConfig(next);
}
