/**
 * dsh-edge-glow — Client half: the「跑马灯」settings page.
 *
 * One page in 设置 → 跑马灯 that edits everything the Host half treats as
 * tunable, with a one-line explanation of what each knob does to the light.
 *
 * The page owns no defaults: it renders the field table the Host returns from
 * `/api/edge-glow/settings`, so labels, help text, ranges and control types all
 * live in `config.js` on the Host side. Every edit is POSTed and applied to the
 * running helper immediately (no restart, no reload of the plugin).
 */
window.__ModuleLoader__.load({
  id: 'dsh-edge-glow',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const NS = 'dsh-edge-glow';
    const API = '/api/edge-glow/settings';

    const DICTS = {
      zh: {
        title: '跑马灯',
        description:
          'AI 思考期间 DSH 原生窗口四周的流光。所有改动立即生效，不需要重启；设置会保存在本机，重启 DSH 后继续有效。',
        loading: '正在读取当前设置…',
        failed: '读取设置失败',
        retry: '重试',
        reset: '恢复默认值',
        resetHint: '清除本页保存的改动，回到插件内置的调优值。',
        resetConfirm: '再点一次确认恢复默认',
        applied: '已应用',
  stale: '这个值没写进去（被判为过期请求），再拖一次',
        saving: '正在应用…',
        storedAt: '设置文件',
        hotHint: '悬停或用方向键微调滑杆；拖动滑块时可以看到光带实时变化。',
        off: '已关闭',
        on: '已开启',
      },
      en: {
        title: 'Window glow',
        description:
          'The flowing light around the native DSH window while the model is working. Every change applies instantly, no restart; the settings are stored locally and survive a restart.',
        loading: 'Loading current settings…',
        failed: 'Could not read the settings',
        retry: 'Retry',
        reset: 'Restore defaults',
        resetHint: 'Clears what this page saved and goes back to the tuned values.',
        resetConfirm: 'Click again to confirm',
        applied: 'Applied',
  stale: 'That value was not stored (request looked stale); drag again',
        saving: 'Applying…',
        storedAt: 'Settings file',
        hotHint: 'Drag a slider and watch the ribbon change while you drag.',
        off: 'Off',
        on: 'On',
      },
    };

    const CSS = `
.eg-page{box-sizing:border-box;display:flex;flex-direction:column;gap:18px;width:100%;max-width:760px;padding:2px 2px 40px;color:var(--dsw-alias-label-primary)}
.eg-head{display:flex;flex-direction:column;gap:8px}
.eg-title{margin:0;font-size:18px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary)}
.eg-desc{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.eg-swatch{box-sizing:border-box;height:6px;width:100%;border-radius:999px;opacity:.9;background:linear-gradient(90deg,#2a6bff,#00d2e6,#7b5bff,#ff5ec4,#ffb86b,#2a6bff)}
.eg-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.eg-status{min-height:18px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.eg-status[data-tone="success"]{color:var(--dsw-alias-state-success-primary)}
.eg-status[data-tone="error"]{color:var(--dsw-alias-state-error-primary)}
.eg-card{box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.eg-card-note{margin:0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-tertiary)}
.eg-section-label{font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}
.eg-field{display:flex;flex-direction:column;gap:8px;padding-top:2px}
.eg-field + .eg-field{border-top:1px solid var(--dsw-alias-border-l2);padding-top:14px}
.eg-row{display:flex;align-items:center;justify-content:space-between;gap:16px}
.eg-row-label{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.eg-row-title{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.eg-badge{margin-left:6px;padding:0 6px;border-radius:999px;font-size:11px;line-height:17px;vertical-align:1px;white-space:nowrap;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-muted,rgba(127,127,127,.12))}
.eg-row-sub{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.eg-value{flex:none;font-size:13px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap}
.eg-numwrap{display:flex;align-items:center;flex:none;gap:3px}
.eg-num{box-sizing:border-box;width:68px;height:24px;padding:0 6px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;font-variant-numeric:tabular-nums;line-height:1;text-align:right;cursor:text;appearance:textfield;-moz-appearance:textfield}
.eg-num:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}
.eg-num:focus{outline:none;border-color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.eg-num:disabled{opacity:.5;cursor:not-allowed}
.eg-num::-webkit-outer-spin-button,.eg-num::-webkit-inner-spin-button{appearance:none;-webkit-appearance:none;margin:0}
.eg-unit{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.eg-range{box-sizing:border-box;width:100%;height:20px;margin:0;padding:0;-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer}
.eg-range::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:var(--dsw-alias-border-l2)}
.eg-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5px;border:0;border-radius:50%;background:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.25)}
.eg-range:hover::-webkit-slider-thumb{box-shadow:0 1px 4px rgba(0,0,0,.35)}
.eg-range:disabled{opacity:.5;cursor:not-allowed}
.eg-switch{display:inline-flex;align-items:center;height:24px;padding:0;border:0;background:transparent;cursor:pointer}
.eg-switch-track{position:relative;display:inline-block;width:36px;height:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-mask-1);transition:background .15s ease,border-color .15s ease}
.eg-switch-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-tertiary);transition:transform .15s ease,background .15s ease}
.eg-switch[data-on="true"] .eg-switch-track{border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-label-primary)}
.eg-switch[data-on="true"] .eg-switch-thumb{transform:translateX(16px);background:var(--dsw-alias-bg-layer-2)}
.eg-switch:disabled{opacity:.5;cursor:not-allowed}
.eg-segment{box-sizing:border-box;display:flex;gap:2px;width:100%;max-width:360px;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-mask-1)}
.eg-segment-item{flex:1;height:30px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap}
.eg-segment-item:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.eg-segment-item[data-active="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.eg-segment-item:disabled{opacity:.5;cursor:not-allowed}
.eg-button{box-sizing:border-box;height:32px;padding:0 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;line-height:1;cursor:pointer}
.eg-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.eg-button:disabled{opacity:.5;cursor:not-allowed}
.eg-button[data-tone="danger"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.eg-foot{display:flex;flex-direction:column;gap:4px;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.eg-path{font-family:var(--dsw-alias-font-family-mono,ui-monospace,Menlo,Consolas,monospace);font-size:11px;word-break:break-all}
`;

    function lang() {
      const text = String(
        (document.documentElement && document.documentElement.lang) || navigator.language || '',
      ).toLowerCase();
      return text.startsWith('zh') ? 'zh' : 'en';
    }

    /** Field text is `{zh, en}` on the wire; the locale decides which one shows. */
    function pick(value, locale) {
      if (value && typeof value === 'object') return value[locale] || value.zh || value.en || '';
      return value === undefined || value === null ? '' : String(value);
    }

    function decimalsOf(step) {
      const text = String(step);
      const dot = text.indexOf('.');
      return dot < 0 ? 0 : text.length - dot - 1;
    }

    /** 10 with step 1 must stay "10" — only strip zeros that trail a decimal point. */
    function trimZeros(text) {
      if (text.indexOf('.') < 0) return text;
      return text.replace(/0+$/, '').replace(/\.$/, '');
    }

    function formatNumber(field, value) {
      if (field.key === 'radius' && Number(value) < 0) return 'auto';
      const n = Number(value);
      if (!Number.isFinite(n)) return '';
      return trimZeros(n.toFixed(decimalsOf(field.step)));
    }

    async function request(path, body) {
      const response = await fetch(
        path,
        body === undefined
          ? { credentials: 'same-origin' }
          : {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
      );
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.ok !== true) {
        throw new Error((payload && payload.error) || `HTTP ${response.status}`);
      }
      return payload;
    }

    /**
     * The number on the right is both a readout and an input: click it, type a
     * value, Enter or blur commits. Same range as the slider, no dead ends.
     */
    function NumberBox(props) {
      const { field, value, disabled, onCommit, locale, describedBy } = props;
      const [text, setText] = useState(formatNumber(field, value));
      const [focused, setFocused] = useState(false);
      /* Escape and Enter both blur the input, and blur commits. Without this
         flag Escape wrote the value it was supposed to discard, and Enter
         posted the same value twice. */
      const skipCommit = useRef(false);

      useEffect(() => {
        if (!focused) setText(formatNumber(field, value));
      }, [value, focused, field]);

      const clamp = (n) => {
        const min = field.min === undefined ? -Infinity : Number(field.min);
        const max = field.max === undefined ? Infinity : Number(field.max);
        return Math.min(max, Math.max(min, n));
      };

      const commit = () => {
        const raw = String(text).trim();
        if (raw === 'auto' && field.key === 'radius') {
          setText('auto');
          if (Number(value) !== -1) onCommit(-1);
          return;
        }
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) {
          setText(formatNumber(field, value));
          return;
        }
        const next = clamp(n);
        setText(formatNumber(field, next));
        if (next !== Number(value)) onCommit(next);
      };

      return h(
        'div',
        { className: 'eg-numwrap' },
        h('input', {
          /* The radius field's default is the word `auto`; a number input
             silently blanks any value that is not a number, which left the
             control looking empty. */
          type: field.key === 'radius' ? 'text' : 'number',
          className: 'eg-num',
          value: text,
          min: field.min,
          max: field.max,
          step: field.step,
          disabled,
          inputMode: 'decimal',
          'aria-label': pick(field.label, locale),
          ...(describedBy || {}),
          onFocus: () => setFocused(true),
          onChange: (event) => setText(event.target.value),
          onBlur: () => {
            setFocused(false);
            if (skipCommit.current) {
              skipCommit.current = false;
              return;
            }
            commit();
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              skipCommit.current = true;
              commit();
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              skipCommit.current = true;
              setText(formatNumber(field, value));
              event.currentTarget.blur();
            }
          },
        }),
        field.unit ? h('span', { className: 'eg-unit' }, field.unit) : null,
      );
    }

    function Field(props) {
      const { field, value, disabled, onPreview, onCommit, locale } = props;
      const label = pick(field.label, locale);
      const hint = pick(field.hint, locale);
      /* Screen readers need the help text attached to the control, not parked
         next to it. */
      const hintId = hint ? `eg-hint-${field.key}` : undefined;
      const describedBy = hintId ? { 'aria-describedby': hintId } : null;
      const hintNode = hint ? h('p', { className: 'eg-row-sub', id: hintId }, hint) : null;
      /* Some knobs only bite in one situation (the inward light needs a
         monitor-filling window, the poll rates never change a pixel). A chip
         next to the name says so before the user drags it and concludes the
         page is broken. */
      const badge = field.badge ? pick(field.badge, locale) : '';
      const titleNode = h(
        'span',
        { className: 'eg-row-title' },
        label,
        badge ? h('span', { className: 'eg-badge' }, badge) : null,
      );
      const head = h(
        'div',
        { className: 'eg-row' },
        h(
          'div',
          { className: 'eg-row-label' },
          titleNode,
          hintNode,
        ),
        field.kind === 'slider'
          ? h(NumberBox, { field, value, disabled, onCommit, locale, describedBy })
          : null,
      );

      if (field.kind === 'switch') {
        const on = value === true;
        return h(
          'div',
          { className: 'eg-field' },
          h(
            'div',
            { className: 'eg-row' },
            h(
              'div',
              { className: 'eg-row-label' },
              titleNode,
              hintNode,
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                className: 'eg-switch',
                'data-on': String(on),
                'aria-checked': on,
                'aria-label': label,
                ...(describedBy || {}),
                disabled,
                onClick: () => onCommit(!on),
              },
              h('span', { className: 'eg-switch-track' }, h('span', { className: 'eg-switch-thumb' })),
            ),
          ),
        );
      }

      if (field.kind === 'select') {
        return h(
          'div',
          { className: 'eg-field' },
          head,
          h(
            'div',
            {
              className: 'eg-segment',
              role: 'radiogroup',
              'aria-label': label,
              ...(describedBy || {}),
              /* Arrow keys are part of the radiogroup contract; without them the
                 control is mouse-only for keyboard users. */
              onKeyDown: (event) => {
                const step =
                  event.key === 'ArrowRight' || event.key === 'ArrowDown'
                    ? 1
                    : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                      ? -1
                      : 0;
                if (!step) return;
                const options = field.options || [];
                const at = options.findIndex((option) => option.value === value);
                if (at < 0) return;
                event.preventDefault();
                const next = options[(at + step + options.length) % options.length];
                if (next && !disabled) onCommit(next.value);
              },
            },
            (field.options || []).map((option) =>
              h(
                'button',
                {
                  key: String(option.value),
                  type: 'button',
                  role: 'radio',
                  'aria-checked': value === option.value,
                  className: 'eg-segment-item',
                  'data-active': String(value === option.value),
                  disabled,
                  onClick: () => onCommit(option.value),
                },
                pick(option.label, locale),
              ),
            ),
          ),
        );
      }

      return h(
        'div',
        { className: 'eg-field' },
        head,
        h('input', {
          type: 'range',
          className: 'eg-range',
          min: field.min,
          max: field.max,
          step: field.step,
          value: Number(value),
          disabled,
          'aria-label': label,
          ...(describedBy || {}),
          /* Dragging only previews locally + throttled POSTs; release flushes. */
          onChange: (event) => onPreview(Number(event.target.value)),
          onPointerUp: () => onCommit(),
          onKeyUp: () => onCommit(),
          onBlur: () => onCommit(),
        }),
      );
    }

    function GlowPage(props) {
      const t = props.t;
      const locale = useMemo(lang, []);
      const [state, setState] = useState({ phase: 'loading', groups: [], values: {}, file: '', error: '' });
      const [status, setStatus] = useState(null);
      const [pending, setPending] = useState(0);
      const [confirmReset, setConfirmReset] = useState(false);
      /* While a control is being dragged its value lives here, so the thumb never
         waits for (or gets dragged back by) a POST round trip. */
      const [draft, setDraft] = useState({});
      const draftRef = useRef({});
      /* Last POST time per key (throttle) and the trailing timer that lands the
         final value of a gesture (flush). */
      const sentAt = useRef(new Map());
      const trailing = useRef(new Map());
      const dragging = useRef(new Set());
      /* Monotonic request id: two POSTs from one drag can finish in the opposite
         order, and the older reply used to overwrite the thumb (and the file)
         with an intermediate value. */
      const seqCounter = useRef(0);
      const appliedSeq = useRef(0);
      /* Namespace for seq: a remount restarts numbering at 1, so the server has
         to know this is a new page rather than a late request. */
      const session = useMemo(() => Math.random().toString(36).slice(2, 10), []);

      const writeDraft = (next) => {
        draftRef.current = next;
        setDraft(next);
      };

      const clearTimers = () => {
        trailing.current.forEach((timer) => clearTimeout(timer));
        trailing.current.clear();
        sentAt.current.clear();
        dragging.current.clear();
      };

      const dropDraft = useCallback((key) => {
        if (!(key in draftRef.current)) return;
        const next = { ...draftRef.current };
        delete next[key];
        draftRef.current = next;
        setDraft(next);
      }, []);

      const load = useCallback(async () => {
        try {
          const payload = await request(API);
          clearTimers();
          draftRef.current = {};
          setDraft({});
          setState({
            phase: 'ready',
            groups: Array.isArray(payload.groups) ? payload.groups : [],
            values: payload.values || {},
            file: payload.file || '',
            error: '',
          });
        } catch (error) {
          setState((prev) => ({ ...prev, phase: 'error', error: String(error.message || error) }));
        }
      }, []);

      useEffect(() => {
        load();
      }, [load]);

      useEffect(() => {
        if (!status || status.tone !== 'success') return undefined;
        const timer = setTimeout(() => setStatus(null), 1800);
        return () => clearTimeout(timer);
      }, [status]);

      /* Apply one value for real: POST, then merge — keeping any value that is
         still under the user's finger instead of snapping it back. */
      const apply = useCallback(
        async (key, value) => {
          const seq = (seqCounter.current += 1);
          setPending((n) => n + 1);
          try {
            const payload = await request(API, { patch: { [key]: value }, seq, session });
            if (seq <= appliedSeq.current) return;
            appliedSeq.current = seq;
            const server = payload.values || {};
            setState((prev) => {
              const next = { ...prev.values };
              for (const name of Object.keys(server)) {
                next[name] = name in draftRef.current ? draftRef.current[name] : server[name];
              }
              /* A reply flagged stale was never applied: keeping the value under
                 the finger is what stops the thumb from snapping back. */
              if (!payload.stale && server[key] !== undefined) next[key] = server[key];
              return { ...prev, values: next };
            });
            if (payload.stale) setStatus({ tone: 'error', text: t('stale') });
            else if (draftRef.current[key] === value) dropDraft(key);
            setStatus({ tone: 'success', text: t('applied') });
          } catch (error) {
            dropDraft(key);
            setStatus({ tone: 'error', text: String(error.message || error) });
          } finally {
            setPending((n) => Math.max(0, n - 1));
          }
        },
        [dropDraft, t],
      );

      /* Switch / select / typed number: no gesture to ride, apply at once. */
      const commit = useCallback(
        (key, value) => {
          const timer = trailing.current.get(key);
          if (timer) {
            clearTimeout(timer);
            trailing.current.delete(key);
          }
          dragging.current.delete(key);
          writeDraft({ ...draftRef.current, [key]: value });
          apply(key, value);
        },
        [apply],
      );

      /* Slider drag: instant locally, at most one POST per 120 ms, and the last
         value of a gesture always lands (flush on release). */
      const preview = useCallback(
        (key, value) => {
          dragging.current.add(key);
          writeDraft({ ...draftRef.current, [key]: value });
          const gap = 120;
          const now = Date.now();
          const rec = sentAt.current.get(key);
          if (!rec || now - rec >= gap) {
            sentAt.current.set(key, now);
            apply(key, value);
            return;
          }
          const queued = trailing.current.get(key);
          if (queued) clearTimeout(queued);
          trailing.current.set(
            key,
            setTimeout(() => {
              trailing.current.delete(key);
              sentAt.current.set(key, Date.now());
              const latest = draftRef.current[key];
              if (latest !== undefined) apply(key, latest);
            }, gap - (now - rec)),
          );
        },
        [apply],
      );

      const flush = useCallback(
        (key) => {
          const timer = trailing.current.get(key);
          if (timer) {
            clearTimeout(timer);
            trailing.current.delete(key);
          }
          if (!dragging.current.has(key)) return;
          dragging.current.delete(key);
          const latest = draftRef.current[key];
          if (latest === undefined) return;
          sentAt.current.set(key, Date.now());
          apply(key, latest);
        },
        [apply],
      );

      const reset = useCallback(async () => {
        if (!confirmReset) {
          setConfirmReset(true);
          setTimeout(() => setConfirmReset(false), 4000);
          return;
        }
        setConfirmReset(false);
        setPending((n) => n + 1);
        try {
          const payload = await request(`${API}/reset`, {});
          clearTimers();
          draftRef.current = {};
          setDraft({});
          setState((prev) => ({ ...prev, values: payload.values || prev.values }));
          setStatus({ tone: 'success', text: t('applied') });
        } catch (error) {
          setStatus({ tone: 'error', text: String(error.message || error) });
        } finally {
          setPending((n) => Math.max(0, n - 1));
        }
      }, [confirmReset, t]);

      const busy = state.phase !== 'ready';
      const disabled = busy;
      const resetDisabled = busy || pending > 0;
      const valueOf = (key) => (key in draft ? draft[key] : state.values[key]);

      if (state.phase === 'loading') {
        return h('div', { className: 'eg-page' }, h('style', null, CSS), h('p', { className: 'eg-desc' }, t('loading')));
      }
      if (state.phase === 'error') {
        return h(
          'div',
          { className: 'eg-page' },
          h('style', null, CSS),
          h('h2', { className: 'eg-title' }, t('title')),
          h('p', { className: 'eg-desc' }, `${t('failed')}: ${state.error}`),
          h('button', { type: 'button', className: 'eg-button', onClick: load }, t('retry')),
        );
      }

      return h(
        'div',
        { className: 'eg-page', 'data-dsh-edge-glow': 'settings' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'eg-head' },
          h('h2', { className: 'eg-title' }, t('title')),
          h('p', { className: 'eg-desc' }, t('description')),
          h('div', { className: 'eg-swatch', 'aria-hidden': 'true' }),
        ),
        h(
          'div',
          { className: 'eg-bar' },
          h(
            'span',
            { className: 'eg-status', 'data-tone': status ? status.tone : '', 'aria-live': 'polite' },
            status ? status.text : pending > 0 ? t('saving') : t('hotHint'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'eg-button',
              'data-tone': confirmReset ? 'danger' : '',
              disabled: resetDisabled,
              onClick: reset,
            },
            confirmReset ? t('resetConfirm') : t('reset'),
          ),
        ),
        state.groups.map((group) =>
          h(
            'section',
            { className: 'eg-card', key: group.key },
            h('div', { className: 'eg-section-label' }, pick(group.title, locale)),
            group.note ? h('p', { className: 'eg-card-note' }, pick(group.note, locale)) : null,
            (group.fields || []).map((field) =>
              h(Field, {
                key: field.key,
                field,
                value: valueOf(field.key),
                locale,
                disabled,
                onPreview: (next) => preview(field.key, next),
                onCommit: (next) => (next === undefined ? flush(field.key) : commit(field.key, next)),
              }),
            ),
          ),
        ),
        h(
          'div',
          { className: 'eg-foot' },
          h('span', null, `${t('storedAt')}:`),
          h('span', { className: 'eg-path' }, state.file || '~/.dsh/dsh-edge-glow/settings.json'),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'dsh-edge-glow: dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'edge-glow',
              /* Right after window-size / cost-meter (30), before the browser row. */
              order: 31,
              label: () => t('title'),
              locale: NS,
            },
            (props) => h(GlowPage, Object.assign({}, props, { t })),
          ),
        );
      },
    };
  },
});
