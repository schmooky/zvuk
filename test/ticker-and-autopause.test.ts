import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine, type TickSource } from '../src/index';

type Ctor = new (opts?: AudioContextOptions) => AudioContext;
type StatefulCtx = AudioContext & {
  _setState: (s: 'suspended' | 'running' | 'closed' | 'interrupted') => void;
};

describe('TickSource injection', () => {
  it('subscribes lazily — only when a task is scheduled', async () => {
    let subscribed = 0;
    const handlers = new Set<() => void>();
    const tickSource: TickSource = {
      subscribe(handler) {
        subscribed += 1;
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };

    const engine = createEngine({ buses: { sfx: {} }, tickSource });
    await engine.unlock();

    expect(subscribed).toBe(0);

    engine.scheduleAt(engine.now + 100, () => {});
    expect(subscribed).toBe(1);
    expect(handlers.size).toBe(1);

    await engine.close();
  });

  it('dispatches due tasks when the host ticker fires (no setTimeout in flight)', async () => {
    const handlers = new Set<() => void>();
    const tickSource: TickSource = {
      subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };

    const engine = createEngine({ buses: { sfx: {} }, tickSource });
    await engine.unlock();

    let fired = false;
    engine.scheduleAt(engine.now - 0.01, () => {
      fired = true;
    });

    expect(fired).toBe(false);
    for (const h of handlers) h();
    expect(fired).toBe(true);

    await engine.close();
  });

  it('unsubscribes from the host ticker once the task queue drains', async () => {
    const handlers = new Set<() => void>();
    let subscribed = 0;
    let unsubscribed = 0;
    const tickSource: TickSource = {
      subscribe(handler) {
        subscribed += 1;
        handlers.add(handler);
        return () => {
          unsubscribed += 1;
          handlers.delete(handler);
        };
      },
    };

    const engine = createEngine({ buses: { sfx: {} }, tickSource });
    await engine.unlock();

    engine.scheduleAt(engine.now - 0.01, () => {});
    expect(subscribed).toBe(1);
    expect(unsubscribed).toBe(0);

    for (const h of handlers) h();
    expect(unsubscribed).toBe(1);

    engine.scheduleAt(engine.now - 0.01, () => {});
    expect(subscribed).toBe(2);

    await engine.close();
  });

  it('dispose() releases the host ticker subscription', async () => {
    let active = 0;
    const tickSource: TickSource = {
      subscribe() {
        active += 1;
        return () => {
          active -= 1;
        };
      },
    };

    const engine = createEngine({ buses: { sfx: {} }, tickSource });
    await engine.unlock();
    engine.scheduleAt(engine.now + 100, () => {});
    expect(active).toBe(1);

    await engine.close();
    expect(active).toBe(0);
  });

  it('without tickSource, setTimeout still drives dispatch (legacy behaviour)', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();

    let fired = false;
    engine.scheduleAt(engine.now + 0.05, () => {
      fired = true;
    });

    await new Promise((res) => setTimeout(res, 120));
    expect(fired).toBe(true);
    await engine.close();
  });
});

describe('autoPauseOnHidden', () => {
  const visibilityListeners: EventListenerOrEventListenerObject[] = [];
  const realAdd = document.addEventListener.bind(document);

  beforeEach(() => {
    visibilityListeners.length = 0;
    document.addEventListener = vi.fn(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: AddEventListenerOptions | boolean,
      ) => {
        if (type === 'visibilitychange') visibilityListeners.push(listener);
        return realAdd(type, listener, opts);
      },
    ) as typeof document.addEventListener;
  });

  afterEach(() => {
    document.addEventListener = realAdd;
  });

  it('attaches a visibilitychange handler by default', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();
    expect(visibilityListeners.length).toBeGreaterThan(0);
    await engine.close();
  });

  it('skips the visibilitychange handler when autoPauseOnHidden: false', async () => {
    const engine = createEngine({ buses: { sfx: {} }, autoPauseOnHidden: false });
    await engine.unlock();
    expect(visibilityListeners.length).toBe(0);
    await engine.close();
  });

  describe('in a tab that starts hidden', () => {
    // A background tab where autoplay is allowed: the context starts without
    // the tab ever having been seen, so no visibilitychange has fired yet.
    let visibility: DocumentVisibilityState = 'hidden';

    beforeEach(() => {
      visibility = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    });

    afterEach(() => {
      delete (document as { visibilityState?: unknown }).visibilityState;
    });

    it('keeps the context suspended until the tab shows', async () => {
      const engine = createEngine({ buses: { sfx: {} } });
      await engine.unlock();
      expect(engine.context.state).toBe('suspended');
      expect(engine.state).toBe('suspended');

      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 250));
      expect(engine.context.state).toBe('running');
      expect(engine.state).toBe('live');
      await engine.close();
    });

    // Per spec a context is created 'suspended' and the browser moves it to
    // 'running' on a later task, with a statechange, when autoplay is allowed.
    // Nothing calls unlock() on that path: loading a sound creates the context.
    it('pauses a context the browser starts after creating it', async () => {
      const engine = createEngine({ buses: { sfx: {} } });
      const ctx = engine.context as StatefulCtx;
      expect(ctx.state).toBe('suspended');

      ctx._setState('running');
      await Promise.resolve();
      expect(ctx.state).toBe('suspended');
      await engine.close();
    });

    // Chromium creates the context already 'running', with no statechange.
    it('pauses a context created running', async () => {
      const g = globalThis as unknown as { AudioContext: Ctor };
      const Fake = g.AudioContext;
      g.AudioContext = class extends Fake {
        constructor(opts?: AudioContextOptions) {
          super(opts);
          (this as unknown as { state: string }).state = 'running';
        }
      };
      try {
        const engine = createEngine({ buses: { sfx: {} } });
        const ctx = engine.context;
        await Promise.resolve();
        expect(ctx.state).toBe('suspended');
        await engine.close();
      } finally {
        g.AudioContext = Fake;
      }
    });

    it('leaves it running when autoPauseOnHidden: false', async () => {
      const engine = createEngine({ buses: { sfx: {} }, autoPauseOnHidden: false });
      await engine.unlock();
      expect(engine.context.state).toBe('running');
      expect(engine.state).toBe('live');
      await engine.close();
    });
  });
});
