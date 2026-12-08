import type { TickSource } from '../types';
import type { AudioContextHost } from './context';

type ScheduledTask = {
  audioTime: number;
  fn: () => void;
  cancelled: boolean;
};

/**
 * Audio-clock task scheduler driven by AudioContext time.
 *
 * Tasks are sorted by their target audio time and dispatched from a tick
 * source: an injected `TickSource` (host's render loop — Pixi, GSAP) when
 * configured, otherwise `setTimeout`. This dispatches JS callbacks, so it is
 * NOT sample-accurate — the drift vs `ctx.currentTime` is bounded by one tick
 * (a few ms for setTimeout, ~16 ms at 60 fps for an external ticker) when the
 * main thread is keeping up, and by however long it was wedged when it isn't.
 * For true sample-accurate playback, callers should stamp Web Audio API
 * parameters (gain ramps, source.start) directly with the `audioTime` they
 * scheduled against (close over it) — that scheduling happens on the audio
 * thread and is unaffected by tab-blur throttling either way.
 *
 * Clamp that stamp to the clock — `Math.max(audioTime, ctx.currentTime)` —
 * because a task can run after its own time has passed, and engines don't
 * refuse a past-dated event, they pull it up to the current time. Stamp two
 * that are both behind the clock and they land on the same instant, where the
 * second is refused with NotSupportedError for overlapping the first.
 *
 * Tick-source mode subscribes lazily — only while there are pending tasks —
 * so a 60 fps host loop isn't waking the scheduler 60 times a second to do
 * nothing.
 */
export class Scheduler {
  private tasks: ScheduledTask[] = [];
  /** Cancelled-but-still-queued task count, for compaction. */
  private cancelled = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The context whose next state change re-arms the timer, while its clock is stopped. */
  private parkedOn: AudioContext | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private host: AudioContextHost,
    private tickSource?: TickSource,
  ) {}

  scheduleAt(audioTime: number, fn: () => void): () => void {
    const task: ScheduledTask = { audioTime, fn, cancelled: false };
    // Binary-search insert. Tasks arrive in roughly ascending order, so a
    // full sort per insert was O(n log n) on an already-sorted array for
    // every scheduled event.
    this.tasks.splice(this.insertionIndex(audioTime), 0, task);
    this.arm();
    return () => {
      if (task.cancelled) return;
      task.cancelled = true;
      this.cancelled++;
      // Cancelled tasks were only dropped when a tick happened to walk the
      // queue. A caller that schedules and cancels far-future tasks kept
      // every one of them alive.
      if (this.cancelled > 32 && this.cancelled * 2 > this.tasks.length) this.compact();
    };
  }

  private insertionIndex(audioTime: number): number {
    let lo = 0;
    let hi = this.tasks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.tasks[mid]!.audioTime <= audioTime) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private compact(): void {
    this.tasks = this.tasks.filter((t) => !t.cancelled);
    this.cancelled = 0;
  }

  private arm(): void {
    if (this.tickSource) {
      if (!this.unsubscribe) {
        this.unsubscribe = this.tickSource.subscribe(() => this.tick());
      }
      return;
    }
    this.rearmTimer();
  }

  private rearmTimer(): void {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.unpark();
    const next = this.tasks.find((t) => !t.cancelled);
    if (!next) return;

    const now = this.host.now;
    const delayMs = Math.max(0, (next.audioTime - now) * 1000);
    const ctx = this.host.peek();
    if (delayMs > 0 && ctx && ctx.state !== 'running') {
      // Nothing comes due on a stopped clock. A timer here found nothing due
      // and re-armed for the same delay, as often as the browser allows when
      // the next task was a few ms away. Wait for the context to run again.
      this.parkedOn = ctx;
      ctx.addEventListener('statechange', this.onClockState);
      return;
    }
    this.timer = setTimeout(() => this.tick(), delayMs);
  }

  private onClockState = (): void => {
    this.rearmTimer();
  };

  private unpark(): void {
    this.parkedOn?.removeEventListener('statechange', this.onClockState);
    this.parkedOn = null;
  }

  private tick(): void {
    if (this.timer != null) {
      // setTimeout-mode tick fired — the timer ref is now spent.
      this.timer = null;
    }
    const now = this.host.now;
    const due: ScheduledTask[] = [];
    const remaining: ScheduledTask[] = [];
    for (const t of this.tasks) {
      if (t.cancelled) continue;
      if (t.audioTime <= now) due.push(t);
      else remaining.push(t);
    }
    this.tasks = remaining;
    this.cancelled = 0;
    for (const t of due) {
      try {
        t.fn();
      } catch (e) {
        // Don't let one bad task starve the rest.
        console.error('[zvuk] scheduled task threw', e);
      }
    }

    if (this.tasks.length === 0) {
      // Idle — release the host ticker subscription so it isn't burning
      // frames on an empty queue.
      if (this.unsubscribe) {
        this.unsubscribe();
        this.unsubscribe = null;
      }
      return;
    }

    if (!this.tickSource) this.rearmTimer();
  }

  dispose(): void {
    if (this.timer != null) clearTimeout(this.timer);
    this.timer = null;
    this.unpark();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.tasks = [];
    this.cancelled = 0;
  }
}
