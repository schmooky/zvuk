import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEngine } from '../src/index';

type Ctor = new (opts?: AudioContextOptions) => AudioContext;
type StatefulCtx = AudioContext & {
  _setState: (s: 'suspended' | 'running' | 'closed' | 'interrupted') => void;
};

// Chromium creates a context inside a user gesture already 'running', with no
// statechange to say so, and so does any browser where autoplay is allowed.
// The fake starts 'suspended', so these specs swap in one that doesn't.
describe('a context that is already running at the first unlock()', () => {
  const g = globalThis as unknown as { AudioContext: Ctor };
  let Fake: Ctor;

  beforeEach(() => {
    Fake = g.AudioContext;
    const Base = Fake;
    g.AudioContext = class extends Base {
      constructor(opts?: AudioContextOptions) {
        super(opts);
        (this as unknown as { state: string }).state = 'running';
      }
    };
  });

  afterEach(() => {
    g.AudioContext = Fake;
  });

  it('resume() resumes after suspend()', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();
    expect(engine.state).toBe('live');

    await engine.suspend();
    expect(engine.context.state).toBe('suspended');

    await engine.resume();
    expect(engine.context.state).toBe('running');
    expect(engine.state).toBe('live');
    await engine.close();
  });

  it('unlock() recovers a context the OS suspended', async () => {
    const engine = createEngine({ buses: { sfx: {} } });
    await engine.unlock();

    (engine.context as StatefulCtx)._setState('suspended');
    expect(engine.state).toBe('suspended');

    await engine.unlock();
    expect(engine.context.state).toBe('running');
    expect(engine.state).toBe('live');
    await engine.close();
  });
});
