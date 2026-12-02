import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine } from '../src/index';
import { afterAudio } from '../src/runtime/wait';

/**
 * A suspended context's clock does not move, so nothing waiting on it can
 * come due until the context runs again. The waits knew that and stalled with
 * the audio, but they kept polling the clock while they stalled: each check
 * found the same time left and re-armed for it. A wait stopped 3 ms short
 * re-armed every 3 ms, which the browser's 4 ms clamp turns into about 250
 * wake-ups a second, for as long as the tab stayed hidden and unthrottled.
 */

type FakeCtx = AudioContext & {
  _setState: (s: 'suspended' | 'running' | 'closed' | 'interrupted') => void;
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A bare context, running, with no engine listening to its state. */
async function runningContext(): Promise<FakeCtx> {
  const ctx = new AudioContext() as FakeCtx;
  await ctx.resume();
  return ctx;
}

/** How many timers get armed while `ms` of wall time goes by. */
async function timersArmedOver(ms: number): Promise<number> {
  const armed = vi.spyOn(globalThis, 'setTimeout');
  try {
    await vi.advanceTimersByTimeAsync(ms);
    return armed.mock.calls.length;
  } finally {
    armed.mockRestore();
  }
}

/**
 * Start a 100 ms wait and stop the clock 3 ms before it ends. The wait's own
 * timer still fires at 100 ms and finds 3 ms left on a clock that has stopped.
 */
async function stopClockShortOfIt(ctx: FakeCtx, state: 'suspended' | 'interrupted' = 'suspended') {
  await vi.advanceTimersByTimeAsync(97);
  ctx._setState(state);
  await vi.advanceTimersByTimeAsync(10);
}

describe('a wait on a suspended clock arms no timer', () => {
  it('afterAudio waits for the context to run again instead of polling it', async () => {
    const ctx = await runningContext();
    const fn = vi.fn();
    afterAudio(ctx, 0.1, fn);
    await stopClockShortOfIt(ctx);

    expect(await timersArmedOver(1000)).toBe(0);
    expect(fn).not.toHaveBeenCalled();

    // Back on screen: the 3 ms still owed run on the audio clock.
    ctx._setState('running');
    await vi.advanceTimersByTimeAsync(10);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting through an iOS interruption, and a close still ends it', async () => {
    const ctx = await runningContext();
    const fn = vi.fn();
    afterAudio(ctx, 0.1, fn);
    await stopClockShortOfIt(ctx, 'interrupted');
    expect(await timersArmedOver(1000)).toBe(0);

    // The OS hands the context back suspended, not running.
    ctx._setState('suspended');
    expect(await timersArmedOver(1000)).toBe(0);
    expect(fn).not.toHaveBeenCalled();

    // A closed clock never moves again: the wait fires rather than hang.
    ctx._setState('closed');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs every wait parked on the context when it resumes', async () => {
    const ctx = await runningContext();
    const first = vi.fn();
    const second = vi.fn();
    afterAudio(ctx, 0.1, first);
    afterAudio(ctx, 0.1, second);
    await stopClockShortOfIt(ctx);

    ctx._setState('running');
    await vi.advanceTimersByTimeAsync(10);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    // Each fired once and let go of the context: a later hide runs neither.
    ctx._setState('suspended');
    ctx._setState('running');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a wait cancelled on a stopped clock lets go of the context', async () => {
    const ctx = await runningContext();
    const fn = vi.fn();
    const cancel = afterAudio(ctx, 0.1, fn);
    await stopClockShortOfIt(ctx);

    const removed = vi.spyOn(ctx, 'removeEventListener');
    cancel();
    expect(removed).toHaveBeenCalledWith('statechange', expect.any(Function));

    ctx._setState('running');
    await vi.advanceTimersByTimeAsync(200);
    expect(fn).not.toHaveBeenCalled();
  });

  it('a fade stopped by a hide does not wake the page', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();
    await engine.loadSound('pad', 'mock://pad.wav', { bus: 'sfx' });
    const ctx = engine.context as FakeCtx;
    const voice = engine.sound('pad').play({ loop: true });

    let faded = false;
    void voice.fade({ to: 0, duration: 0.1 }).then(() => {
      faded = true;
    });
    await stopClockShortOfIt(ctx);

    expect(await timersArmedOver(1000)).toBe(0);
    expect(faded).toBe(false);

    ctx._setState('running');
    await vi.advanceTimersByTimeAsync(10);
    expect(faded).toBe(true);
    await engine.close();
  });
});

describe('the setTimeout scheduler on a suspended clock arms no timer', () => {
  it('waits for the context to run again instead of polling it', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();
    const ctx = engine.context as FakeCtx;
    const fn = vi.fn();
    engine.scheduleAt(ctx.currentTime + 0.1, fn);
    await stopClockShortOfIt(ctx);

    expect(await timersArmedOver(1000)).toBe(0);
    expect(fn).not.toHaveBeenCalled();

    ctx._setState('running');
    await vi.advanceTimersByTimeAsync(10);
    expect(fn).toHaveBeenCalledTimes(1);
    await engine.close();
  });

  it('still runs a task that is already due on a suspended clock', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();
    const ctx = engine.context as FakeCtx;
    ctx._setState('suspended');

    const fn = vi.fn();
    engine.scheduleAt(ctx.currentTime, fn);
    await vi.advanceTimersByTimeAsync(10);
    expect(fn).toHaveBeenCalledTimes(1);
    await engine.close();
  });
});
