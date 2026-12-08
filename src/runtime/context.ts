import { EngineClosedError } from '../errors';

/**
 * Engine lifecycle, mirroring the underlying AudioContext:
 *
 * - `cold` — no context yet, or a failed unlock.
 * - `unlocking` — a resume() is in flight.
 * - `live` — the context is running.
 * - `suspended` — the context was paused, normally by `autoPauseOnHidden`
 *   on tab hide. Recoverable with `unlock()`.
 * - `interrupted` — iOS took the audio session (phone call, Siri).
 *   `resume()` does not recover from this; the OS has to hand it back.
 * - `closed` — terminal.
 */
export type EngineState = 'cold' | 'unlocking' | 'live' | 'suspended' | 'interrupted' | 'closed';

type StateListener = (s: EngineState) => void;

// AudioContextState in lib.dom.d.ts is 'suspended' | 'running' | 'closed'.
// iOS Safari additionally exposes 'interrupted' during phone calls / Siri /
// other system audio interruptions; widen here so we can switch on it.
type ExtAudioContextState = AudioContextState | 'interrupted';

export interface AudioContextHostOptions {
  /** When false, the host won't suspend the context on tab hide. Default true. */
  autoPauseOnHidden?: boolean;
  /** Forwarded to `new AudioContext({ latencyHint })`. */
  latencyHint?: AudioContextLatencyCategory | number;
}

/**
 * AudioContext host with explicit lifecycle.
 *
 * Lazy: the underlying AudioContext is constructed on first unlock() or
 * touch(), never in the constructor — so createEngine() is safe to call
 * before any user gesture.
 *
 * Idempotent unlock(): repeated calls return the same in-flight promise.
 *
 * Auto-resume on visibility/focus is the documented iOS Safari workaround
 * for AudioContext suspension when a tab loses focus.
 */
export class AudioContextHost {
  private _ctx: AudioContext | null = null;
  private _state: EngineState = 'cold';
  private _unlocking: Promise<void> | null = null;
  private _listeners = new Set<StateListener>();
  private opts: AudioContextHostOptions;
  /**
   * The app suspended on purpose (a pause menu). Auto-resume on tab return
   * and after an iOS interruption leave such a context alone; only
   * `resume()` or `unlock()` brings it back.
   */
  private _userSuspended = false;

  constructor(opts: AudioContextHostOptions = {}) {
    this.opts = opts;
  }

  get state(): EngineState {
    return this._state;
  }

  /** Returns the live AudioContext, constructing it if necessary. */
  touch(): AudioContext {
    if (this._state === 'closed') throw new EngineClosedError();
    if (!this._ctx) {
      const opts: AudioContextOptions = {};
      if (this.opts.latencyHint != null) opts.latencyHint = this.opts.latencyHint;
      const Ctor = resolveAudioContextCtor();
      this._ctx = new Ctor(opts);
      this.attachVisibilityHandler();
      this.attachStateChangeHandler(this._ctx);
      void this.pauseIfHidden(this._ctx);
    }
    return this._ctx;
  }

  /** Returns null instead of constructing — use when you need to peek. */
  peek(): AudioContext | null {
    return this._ctx;
  }

  /** True while the app holds the context suspended via `suspend()`. */
  get userSuspended(): boolean {
    return this._userSuspended;
  }

  /**
   * Suspend the context on the app's behalf. Unlike the automatic suspend on
   * tab hide, this one sticks: returning to the tab doesn't undo it.
   */
  async suspend(): Promise<void> {
    if (this._state === 'closed') throw new EngineClosedError();
    this._userSuspended = true;
    const ctx = this._ctx;
    if (!ctx || ctx.state === 'closed') return;
    if (ctx.state === 'running') await ctx.suspend().catch(() => void 0);
    if (this._state === 'live' || this._state === 'unlocking') this.setState('suspended');
  }

  /** Clear an app suspend and resume. Same as `unlock()`. */
  async resume(): Promise<void> {
    return this.unlock();
  }

  /** Resume the context. Safe to call from any handler; promise resolves to live state. */
  async unlock(): Promise<void> {
    if (this._state === 'closed') throw new EngineClosedError();
    this._userSuspended = false;
    if (this._unlocking) return this._unlocking;
    // Check the context itself, not the cached enum. A context suspended
    // behind our back (autoPauseOnHidden, an OS policy) with the enum still
    // reading 'live' turned a user's manual unlock into a no-op, and there
    // was no way back to audio.
    if (this._state === 'live' && this._ctx?.state === 'running') return;

    this.setState('unlocking');
    const ctx = this.touch();

    const unlocking = (async () => {
      try {
        if (ctx.state === 'suspended') await ctx.resume();
        this.setState('live');
        await this.pauseIfHidden(ctx);
      } catch (e) {
        this.setState('cold');
        throw e;
      }
    })();
    // Cleared once it settles, never before it is stored. A context that is
    // already running (created in a gesture, or where autoplay is allowed)
    // resolves without an await, so a `finally` inside the async function ran
    // before this assignment and left a settled promise here: every later
    // unlock() and resume() returned it and did nothing.
    this._unlocking = unlocking;
    const settle = () => {
      if (this._unlocking === unlocking) this._unlocking = null;
    };
    unlocking.then(settle, settle);

    return unlocking;
  }

  /** Sample-accurate "now" in seconds. */
  get now(): number {
    return this._ctx?.currentTime ?? 0;
  }

  onStateChange(fn: StateListener): () => void {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  async close(): Promise<void> {
    if (this._state === 'closed') return;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibility);
    }
    if (this._ctx) {
      this._ctx.removeEventListener('statechange', this.handleCtxStateChange);
      if (this._ctx.state !== 'closed') {
        await this._ctx.close().catch(() => void 0);
      }
    }
    this._ctx = null;
    this.setState('closed');
    this._listeners.clear();
  }

  private setState(s: EngineState): void {
    if (this._state === s) return;
    this._state = s;
    for (const fn of this._listeners) fn(s);
  }

  private attachVisibilityHandler(): void {
    if (this.opts.autoPauseOnHidden === false) return;
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', this.handleVisibility);
  }

  // The visibility handler only hears a tab change. A context that starts in
  // a tab nobody has looked at yet (a background tab where autoplay is
  // allowed) would play unseen until the tab was shown and hidden again, so
  // it is paused here as a hide would pause it, and the tab's return resumes it.
  private async pauseIfHidden(ctx: AudioContext): Promise<void> {
    if (this.opts.autoPauseOnHidden === false) return;
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return;
    if (ctx.state === 'running') await ctx.suspend().catch(() => void 0);
  }

  private handleVisibility = (): void => {
    if (!this._ctx || this._state === 'closed') return;
    const visible = document.visibilityState === 'visible';
    if (visible) {
      // iOS Safari needs a beat before resume() takes hold reliably.
      setTimeout(() => {
        if (
          document.visibilityState === 'visible' &&
          !this._userSuspended &&
          this._ctx?.state === 'suspended'
        ) {
          void this._ctx.resume().catch(() => void 0);
        }
      }, 200);
    } else {
      void this._ctx.suspend().catch(() => void 0);
    }
  };

  private attachStateChangeHandler(ctx: AudioContext): void {
    ctx.addEventListener('statechange', this.handleCtxStateChange);
  }

  // iOS Safari moves the AudioContext into 'interrupted' on phone calls, Siri,
  // and other system audio takeovers. resume() does not recover from
  // 'interrupted' — we have to wait for the OS to flip it back to 'suspended'
  // and resume from there.
  private handleCtxStateChange = (): void => {
    const ctx = this._ctx;
    if (!ctx || this._state === 'closed') return;
    const state = ctx.state as ExtAudioContextState;

    if (state === 'interrupted') {
      this.setState('interrupted');
      return;
    }

    if (state === 'suspended') {
      if (this._state === 'interrupted') {
        // Same 200ms beat as the visibility path — iOS rejects an immediate
        // resume() right after the state flip.
        setTimeout(() => {
          if (this._ctx === ctx && ctx.state === 'suspended' && !this._userSuspended) {
            void ctx.resume().catch(() => void 0);
          }
        }, 200);
        return;
      }
      // Anything else that suspends a running context — auto-pause on tab
      // hide, an OS policy — has to be reflected, or `state` keeps claiming
      // 'live' over silence.
      if (this._state === 'live' || this._state === 'unlocking') this.setState('suspended');
      return;
    }

    if (state === 'running') {
      const unlocking = this._state === 'unlocking';
      if (this._state !== 'live') this.setState('live');
      // Per spec a context is created 'suspended' and the browser starts it on
      // a later task when autoplay is allowed, with no unlock() involved. In a
      // tab that is still hidden, that start has to be paused like the rest.
      // An unlock() in flight pauses once its resume lands, after it sets
      // 'live'; pausing here too would let that 'live' land on a paused context.
      if (!unlocking) void this.pauseIfHidden(ctx);
    }
  };
}

type AudioContextCtor = new (opts?: AudioContextOptions) => AudioContext;

/**
 * iOS Safari only exposed the prefixed constructor until 14.5, and the
 * codec ladder here still targets iOS 16 and below.
 */
function resolveAudioContextCtor(): AudioContextCtor {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) {
    throw new Error('No AudioContext constructor available in this environment.');
  }
  return Ctor;
}
