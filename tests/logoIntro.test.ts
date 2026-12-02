import { describe, expect, it } from 'vitest';
import { createIntroSession, markIntroPlayed, shouldPlayIntro } from '../src/ui/logoIntro';
import type { StorageLike } from '../src/ui/records';

const KEY = 'stackup.introPlayed';

function mem(init: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k]! : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

const broken: StorageLike = {
  getItem: () => {
    throw new Error('denied');
  },
  setItem: () => {
    throw new Error('denied');
  },
};

describe('logo intro decision', () => {
  it('missing key → plays the intro', () => {
    expect(shouldPlayIntro(mem(), KEY)).toBe(true);
  });
  it("key is '1' → skips the intro", () => {
    expect(shouldPlayIntro(mem({ [KEY]: '1' }), KEY)).toBe(false);
  });
  it('unexpected value → plays the intro', () => {
    expect(shouldPlayIntro(mem({ [KEY]: '0' }), KEY)).toBe(true);
  });
  it('getItem throws → plays the intro', () => {
    expect(shouldPlayIntro(broken, KEY)).toBe(true);
  });
  it('null storage → plays the intro', () => {
    expect(shouldPlayIntro(null, KEY)).toBe(true);
  });
});

describe('logo intro record', () => {
  it("mark writes '1' so the next check skips", () => {
    const s = mem();
    markIntroPlayed(s, KEY);
    expect(s.data[KEY]).toBe('1');
    expect(shouldPlayIntro(s, KEY)).toBe(false);
  });
  it('setItem throws → does not throw', () => {
    expect(() => markIntroPlayed(broken, KEY)).not.toThrow();
  });
  it('null storage → does not throw', () => {
    expect(() => markIntroPlayed(null, KEY)).not.toThrow();
  });
});

describe('logo intro session', () => {
  it('play rejected before playing → key not written', () => {
    const s = mem();
    const session = createIntroSession(s, KEY);
    expect(session.end('playRejected')).toBe(true);
    expect(s.data[KEY]).toBeUndefined();
  });
  it('start timeout → key not written', () => {
    const s = mem();
    const session = createIntroSession(s, KEY);
    expect(session.end('startTimeout')).toBe(true);
    expect(s.data[KEY]).toBeUndefined();
  });
  it('error before playing → key not written', () => {
    const s = mem();
    createIntroSession(s, KEY).end('error');
    expect(s.data[KEY]).toBeUndefined();
  });
  it('playing → key written', () => {
    const s = mem();
    createIntroSession(s, KEY).onPlaying();
    expect(s.data[KEY]).toBe('1');
  });
  it('second end after skip → ignored and first reason kept', () => {
    const session = createIntroSession(mem(), KEY);
    expect(session.end('skip')).toBe(true);
    expect(session.end('ended')).toBe(false);
    expect(session.endReason).toBe('skip');
  });
  it('playing after start timeout ended it → key not written', () => {
    const s = mem();
    const session = createIntroSession(s, KEY);
    session.end('startTimeout');
    session.onPlaying();
    expect(s.data[KEY]).toBeUndefined();
  });
  it('playing then ended → key stays written', () => {
    const s = mem();
    const session = createIntroSession(s, KEY);
    session.onPlaying();
    session.end('ended');
    expect(s.data[KEY]).toBe('1');
  });
});
