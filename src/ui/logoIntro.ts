// DevCol 로고 인트로. 순수 판정/기록 함수(저장소 주입)와, 오버레이를 만들고 끝나면 resolve하는 DOM 함수.
import type { StorageLike } from './records';
import { UI_CONFIG } from './uiConfig';

/** 이 탭 세션에서 인트로를 보여 줘야 하는가. 읽기 실패/저장소 없음 → 보여 준다. */
export function shouldPlayIntro(storage: StorageLike | null, key: string): boolean {
  try {
    return storage?.getItem(key) !== '1';
  } catch {
    return true;
  }
}

/** 인트로를 봤다고 기록한다. 쓰기 실패는 무시. */
export function markIntroPlayed(storage: StorageLike | null, key: string): void {
  try {
    storage?.setItem(key, '1');
  } catch {
    // 저장 불가: 다음 로드에서 다시 보여 줄 뿐
  }
}

export type IntroEndReason = 'ended' | 'skip' | 'error' | 'playRejected' | 'startTimeout' | 'maxTimeout';

export interface IntroSession {
  /** 영상이 실제로 재생을 시작했다. 이미 끝났다면 아무것도 기록하지 않는다. */
  onPlaying(): void;
  /** 인트로를 끝낸다. 처음 호출에서만 true (이후 호출은 무시). */
  end(reason: IntroEndReason): boolean;
  readonly ended: boolean;
  readonly endReason: IntroEndReason | null;
}

/** 기록 시점과 "정확히 한 번 끝남" 규칙을 DOM 없이 다루는 상태. */
export function createIntroSession(storage: StorageLike | null, key: string): IntroSession {
  let endReason: IntroEndReason | null = null;
  return {
    onPlaying(): void {
      if (endReason === null) markIntroPlayed(storage, key);
    },
    end(reason: IntroEndReason): boolean {
      if (endReason !== null) return false;
      endReason = reason;
      return true;
    },
    get ended(): boolean {
      return endReason !== null;
    },
    get endReason(): IntroEndReason | null {
      return endReason;
    },
  };
}

/** window.sessionStorage. 접근 자체가 throw할 수 있어(차단된 iframe 등) try/catch로 감싼다. */
export function sessionStore(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export interface LogoIntroOptions {
  /** 영상 URL (Vite 에셋). */
  src: string;
  /** 끝나는 시점에 평가한다. true면 페이드 없이 바로 제거. */
  reducedMotion: () => boolean;
  storage?: StorageLike | null;
}

const BLOCKED_EVENTS = ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup'] as const;

/**
 * 오버레이를 띄우고 사라진 뒤 resolve한다. 이미 봤으면 아무것도 만들지 않고 바로 resolve.
 * 인트로 동안(그리고 건너뛰기 직후 introGuardMs 동안) 포인터/키 입력은 window 캡처 단계에서 삼켜 게임에 닿지 않는다.
 */
export function playLogoIntro(opts: LogoIntroOptions): Promise<void> {
  const storage = opts.storage === undefined ? sessionStore() : opts.storage;
  if (!shouldPlayIntro(storage, UI_CONFIG.introPlayedKey)) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const root = document.createElement('div');
    root.className = 'logo-intro';
    root.setAttribute('role', 'img');
    root.setAttribute('aria-label', 'DevCol intro');
    root.style.setProperty('--intro-fade-ms', `${UI_CONFIG.introFadeMs}ms`);

    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.setAttribute('muted', '');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.autoplay = true;
    video.preload = 'auto';
    video.setAttribute('aria-hidden', 'true');
    video.src = opts.src;

    const hint = document.createElement('div');
    hint.className = 'logo-intro-skip';
    hint.textContent = 'Tap to skip';
    root.append(video, hint);

    const session = createIntroSession(storage, UI_CONFIG.introPlayedKey);
    let blockUntil = Infinity; // 인트로가 떠 있는 동안은 무한대, 건너뛰기 후에는 guard 만료 시각
    const startTimer = setTimeout(() => finish('startTimeout'), UI_CONFIG.introStartTimeoutMs);
    const maxTimer = setTimeout(() => finish('maxTimeout'), UI_CONFIG.introMaxMs);

    // 게임의 window 리스너보다 먼저(캡처) 실행되어 전파를 끊는다.
    const onInput = (e: Event): void => {
      if (performance.now() >= blockUntil) return;
      if (e instanceof KeyboardEvent) {
        // 브라우저 단축키(Cmd+R 등)는 건드리지 않는다. 포커스 이동/스크롤 키만 막는다.
        if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'Space' || e.code === 'Enter' || e.code === 'Tab')) e.preventDefault();
      } else if (e.type !== 'click') {
        e.preventDefault(); // pointerdown/up: 포커스, 호환 마우스 이벤트, 선택 방지
      }
      e.stopImmediatePropagation();
      if (e.type === 'pointerdown' || e.type === 'keydown') finish('skip');
    };
    for (const t of BLOCKED_EVENTS) window.addEventListener(t, onInput, { capture: true });

    function finish(reason: IntroEndReason): void {
      if (!session.end(reason)) return;
      const skipped = reason === 'skip';
      clearTimeout(startTimer);
      clearTimeout(maxTimer);
      const guardUntil = skipped ? performance.now() + UI_CONFIG.introGuardMs : 0;
      blockUntil = Math.max(guardUntil, performance.now() + UI_CONFIG.introFadeMs + 50); // 페이드 중에도 계속 삼킨다
      const fadeMs = opts.reducedMotion() ? 0 : UI_CONFIG.introFadeMs;
      const remove = (): void => {
        video.pause();
        video.removeAttribute('src');
        video.load();
        root.remove();
        // 리스너는 guard가 끝날 때까지 남긴다 (모션 줄이기처럼 제거가 guard보다 빠를 수 있다)
        blockUntil = guardUntil;
        const left = Math.max(0, guardUntil - performance.now());
        setTimeout(() => {
          for (const t of BLOCKED_EVENTS) window.removeEventListener(t, onInput, { capture: true });
        }, left);
        resolve();
      };
      if (fadeMs > 0) {
        root.classList.add('leaving');
        setTimeout(remove, fadeMs);
      } else {
        remove();
      }
    }

    video.addEventListener('playing', () => {
      clearTimeout(startTimer);
      session.onPlaying();
    });
    video.addEventListener('ended', () => finish('ended'));
    video.addEventListener('error', () => finish('error'));
    document.body.append(root);
    const p = video.play() as Promise<void> | undefined;
    if (p && typeof p.catch === 'function') p.catch(() => finish('playRejected'));
  });
}
