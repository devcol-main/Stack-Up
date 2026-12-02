import { resolveLbEndpoint, type LeaderboardEntry } from './shared/leaderboard';
import { createRng } from './core/rng';
import { StackUpLogic, type StackUpEvent } from './core/StackUpLogic';
import { AudioManager } from './audio/AudioManager';
import { StackUpRenderer } from './view/StackUpRenderer';
import { GameFlow } from './ui/flow';
import { ConfirmGate, ReducedMotionStore, effectiveReducedMotion, hudBest, resetUserData } from './ui/options';
import { BestScore, browserStorage } from './ui/records';
import {
  boardNote,
  createPlayerProfile,
  createStackUpOnlineLeaderboard,
  nicknameToSubmit,
  sameLocalEntry,
  type StackUpStats,
} from './ui/leaderboard';
import { StackUpUi } from './ui/StackUpUi';
import { FrameClock } from './ui/frameClock';
import { waitForFont } from './ui/fonts';
import { UI_CONFIG } from './ui/uiConfig';
import { playLogoIntro } from './ui/logoIntro';
import introUrl from './assets/devcol-intro.mp4';
import { track } from './analytics';
import './ui/ui.css';

declare global {
  interface Window {
    /** 개발 모드 전용 (캡처 스크립트용). 프로덕션 번들에는 없다. */
    __stackUp?: { logic: StackUpLogic };
  }
}

const canvas = document.getElementById('game');
if (canvas instanceof HTMLCanvasElement) {
  const storage = browserStorage();
  // 개발 모드 전용: ?seed=<n> 으로 시드 고정 (README 미디어 캡처용). 프로덕션에서는 항상 Date.now().
  const devSeedParam = import.meta.env.DEV ? new URLSearchParams(location.search).get('seed') : null;
  const devSeed = devSeedParam !== null && devSeedParam !== '' ? Number(devSeedParam) : NaN;
  const logic = new StackUpLogic(createRng(Number.isFinite(devSeed) ? devSeed : Date.now()));
  // 개발 모드 전용: 캡처 스크립트(scripts/capture-media.mjs)가 상태를 읽는 훅. 프로덕션 번들에는 남지 않는다.
  if (import.meta.env.DEV) window.__stackUp = { logic };
  const motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const rmStore = new ReducedMotionStore(storage, UI_CONFIG.reducedMotionKey);
  // 축소 모드 = OS 설정 OR 수동 설정. 둘 중 하나가 바뀔 때마다 applyReducedMotion으로 view와 UI에 함께 반영한다.
  let osReduced = motionQuery?.matches ?? false;
  let manualReduced = rmStore.load();
  const renderer = new StackUpRenderer(canvas, logic, { reducedMotion: effectiveReducedMotion(osReduced, manualReduced) });

  const audio = new AudioManager();
  const flow = new GameFlow(UI_CONFIG.gameOverInputLockSec);
  const ui = new StackUpUi(UI_CONFIG.leaderboardSize);
  const best = new BestScore(storage, UI_CONFIG.bestKey);
  const profile = createPlayerProfile(storage);
  // 온라인 리더보드 서버: <html data-lb-endpoint>가 있으면 그것, devcol.net이면 기본 서버, 그 밖(로컬 dev)은 로컬 전용.
  // 개발 모드 전용: ?lb=http://localhost:8787/lb 로 로컬 Worker에 붙인다.
  const lbOverride = document.documentElement.dataset.lbEndpoint ?? (import.meta.env.DEV ? new URLSearchParams(location.search).get('lb') : null);
  const lbEndpoint = resolveLbEndpoint(location.hostname, lbOverride);
  let leaderboard = createStackUpOnlineLeaderboard(profile, lbEndpoint);
  ui.onReport = (entryId) => leaderboard.report(entryId);
  ui.setMuted(audio.isMuted());
  ui.syncAudio(audio.getSettings());
  ui.setTitleBest(best.value);

  const applyReducedMotion = (): void => {
    const on = effectiveReducedMotion(osReduced, manualReduced);
    renderer.setReducedMotion(on);
    ui.setReducedMotion(on);
  };
  applyReducedMotion();
  motionQuery?.addEventListener('change', (e) => {
    osReduced = e.matches;
    applyReducedMotion();
  });

  // 로고 인트로(탭 세션당 1회): 게임 부팅을 기다리지 않고 위에 덮는다. 입력은 window 캡처 리스너가 삼키므로
  // 아래의 게임 리스너보다 먼저 등록하지 않아도 되지만, 부팅 초반에 시작한다.
  void playLogoIntro({ src: introUrl, reducedMotion: () => effectiveReducedMotion(osReduced, manualReduced) });

  /** 이번 판의 결과 (게임 오버 이벤트에서 채움). 제출은 flow.claimSubmit()으로 판당 1회. */
  const result = { score: 0, floors: 0, maxCombo: 0, durationMs: 0 };
  /** 이번 판 시작 시각 (performance.now). 애널리틱스 game_over의 duration_ms용. */
  let runStartedAt = 0;

  const refreshBoard = (mine: LeaderboardEntry<StackUpStats> | null): void => {
    const round = flow.round;
    leaderboard.getTop(UI_CONFIG.leaderboardSize).then(
      (entries) => {
        // 그 사이 재시작했거나 다른 판이면 버린다
        if (flow.round !== round || flow.phase !== 'gameOver') return;
        const fromServer = leaderboard.lastSource === 'online';
        ui.renderBoard(entries, (e) => (fromServer ? leaderboard.isMine(e) : sameLocalEntry(e, mine)), fromServer);
        ui.setBoardNote(boardNote(leaderboard.online, leaderboard.lastSource, mine ? leaderboard.lastResult : null));
      },
      () => {},
    );
  };

  const submitScore = (): void => {
    if (!flow.claimSubmit()) return;
    const nick = nicknameToSubmit(ui.input.value, profile.nickname);
    profile.setNickname(nick);
    const entry: LeaderboardEntry<StackUpStats> = {
      playerId: profile.playerId,
      nickname: nick,
      score: result.score,
      stats: { floors: result.floors, maxCombo: result.maxCombo },
      ts: Date.now(),
    };
    const durationMs = result.durationMs;
    ui.hideNickForm();
    leaderboard.submit({ ...entry, durationMs }).then(
      () => refreshBoard(entry),
      () => refreshBoard(null),
    );
  };

  // 프레임 루프 밖에서 한 번만 생성 (루프 안 클로저 할당 방지)
  const onEvent = (ev: StackUpEvent): void => {
    renderer.onEvent(ev);
    audio.onEvent(ev);
    if (ev.type === 'perfect') {
      ui.flashPerfect(ev.combo);
    } else if (ev.type === 'milestone') {
      ui.flashMilestone(ev.floors);
      track('stage_clear', { stage: ev.floors, score: logic.score });
    } else if (ev.type === 'gameOver' && flow.endGame()) {
      result.durationMs = Math.round(performance.now() - runStartedAt);
      track('game_over', { stage: ev.floors, score: ev.score, duration_ms: result.durationMs });
      result.score = ev.score;
      result.floors = ev.floors;
      result.maxCombo = ev.maxCombo;
      const isNewBest = best.submit(ev.score);
      ui.setPhase('gameOver');
      ui.showGameOver({ score: ev.score, best: best.value, isNewBest }, profile.nickname);
      ui.setTitleBest(best.value);
      refreshBoard(null);
    }
  };

  const isTextTarget = (t: EventTarget | null): boolean => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;

  /** 입력 순서: unlock → 상태 기계. 닉네임/버튼 같은 UI 요소(data-ui)는 게임 입력으로 취급하지 않는다. */
  const onTap = (): void => {
    const action = flow.tap();
    if (action === 'start' || action === 'retry') {
      // 숨겨질 닉네임 입력에 포커스가 남아 다음 판 Space가 막히지 않게
      const active = document.activeElement;
      if (active instanceof HTMLElement && (isTextTarget(active) || active === ui.retryButton)) active.blur();
      logic.reset();
      runStartedAt = performance.now();
      audio.unduck();
      renderer.reset();
      ui.setScore(0);
      ui.setPhase('playing');
    } else if (action === 'drop') {
      logic.drop();
    }
  };

  // iframe 안에서도 키보드(Space)가 먹도록 첫 포인터 입력에서 포커스를 가져온다.
  const grabFocus = (): void => {
    try {
      window.focus();
      canvas.focus({ preventScroll: true });
    } catch {
      // 포커스 불가 환경은 무시
    }
  };
  window.addEventListener('pointerdown', (e) => {
    audio.unlock();
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('[data-ui]')) return;
    grabFocus();
    e.preventDefault();
    onTap();
  });
  window.addEventListener('keydown', (e) => {
    audio.unlock();
    if (flow.optionsOpen && e.code === 'Escape') {
      closeOptions();
      return;
    }
    if (flow.optionsOpen && e.code === 'Tab') trapTab(e);
    if (isTextTarget(e.target)) return; // 닉네임 입력 중에는 스페이스/M이 게임으로 새지 않는다
    if (e.code === 'KeyM' && !e.repeat) toggleMute();
    if (flow.optionsOpen) return; // 옵션이 열려 있는 동안 Space 등 게임 입력은 무시 (flow.tap()도 막는다)
    // 포커스된 버튼(retry/Submit/Sound)의 Space/Enter는 각 버튼의 click/submit 핸들러만 처리한다.
    // keydown까지 게임 입력으로 처리하면 이중 처리된다(재시작 직후 drop, 점수 미제출, 음소거+drop).
    if (e.target instanceof HTMLElement && e.target.closest('button')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!e.repeat) onTap();
    }
  });

  // ---- 옵션 패널 ----
  // 패널(#options)은 data-ui라서 안쪽/바깥 클릭이 pointerdown 게임 입력으로 새지 않고, flow.optionsOpen이 tap()도 막는다.
  const resetGate = new ConfirmGate(UI_CONFIG.resetConfirmMs);
  let resetTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelReset = (): void => {
    resetGate.cancel();
    if (resetTimer !== null) clearTimeout(resetTimer);
    resetTimer = null;
    ui.setResetArmed(false);
  };
  const openOptions = (): void => {
    if (!flow.openOptions()) return;
    ui.setOptionsOpen(true);
    ui.optClose.focus();
  };
  const closeOptions = (): void => {
    if (!flow.optionsOpen) return;
    cancelReset();
    cancelLbDelete();
    flow.closeOptions();
    ui.setOptionsOpen(false);
    // 열었던 버튼에 포커스가 남아 Space가 다시 열지 않게
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  };
  /** Tab 포커스를 패널 안에서 순환시킨다. */
  const trapTab = (e: KeyboardEvent): void => {
    const items = ui.optionsPanel.querySelectorAll<HTMLElement>('button, input');
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    } else if (!(active instanceof Node) || !ui.optionsPanel.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };
  // 온라인 기록 삭제: Reset과 같은 2단계 확인. 토큰은 모든 게임이 같이 쓰므로 모든 게임의 내 온라인 기록이 지워진다.
  const lbDeleteGate = new ConfirmGate(UI_CONFIG.resetConfirmMs);
  let lbDeleteTimer: ReturnType<typeof setTimeout> | null = null;
  let lbDeleting = false;
  const cancelLbDelete = (): void => {
    lbDeleteGate.cancel();
    if (lbDeleteTimer !== null) clearTimeout(lbDeleteTimer);
    lbDeleteTimer = null;
    if (!lbDeleting) ui.setLbDeleteState('idle');
  };
  ui.optLbDelete.addEventListener('click', () => {
    if (lbDeleting) return;
    if (lbDeleteGate.press(performance.now()) === 'armed') {
      ui.setLbDeleteState('armed');
      if (lbDeleteTimer !== null) clearTimeout(lbDeleteTimer);
      lbDeleteTimer = setTimeout(cancelLbDelete, UI_CONFIG.resetConfirmMs);
      return;
    }
    cancelLbDelete();
    lbDeleting = true;
    ui.setLbDeleteState('busy');
    leaderboard.deleteMine().then((r) => {
      lbDeleting = false;
      ui.setLbDeleteState(r);
      if (flow.phase === 'gameOver') refreshBoard(null);
    });
  });
  ui.optionsButton.addEventListener('click', openOptions);
  ui.optClose.addEventListener('click', closeOptions);
  ui.optSound.addEventListener('click', () => toggleMute());
  ui.optBgm.addEventListener('click', () => audio.setBgmOn(!audio.getSettings().bgmOn));
  ui.optSfx.addEventListener('click', () => audio.setSfxOn(!audio.getSettings().sfxOn));
  ui.optBgmVol.addEventListener('input', () => audio.setBgmVolume(Number(ui.optBgmVol.value) / 100));
  ui.optSfxVol.addEventListener('input', () => audio.setSfxVolume(Number(ui.optSfxVol.value) / 100));
  ui.optReduced.addEventListener('click', () => {
    manualReduced = !manualReduced;
    rmStore.save(manualReduced);
    applyReducedMotion();
  });
  ui.optReset.addEventListener('click', () => {
    if (resetGate.press(performance.now()) === 'armed') {
      ui.setResetArmed(true);
      if (resetTimer !== null) clearTimeout(resetTimer);
      resetTimer = setTimeout(cancelReset, UI_CONFIG.resetConfirmMs);
      return;
    }
    cancelReset();
    resetUserData({ best, storage, leaderboardKey: UI_CONFIG.leaderboardKey });
    leaderboard = createStackUpOnlineLeaderboard(profile, lbEndpoint); // 메모리에 남은 로컬 기록도 비운다
    ui.setTitleBest(best.value);
    ui.refreshAfterReset();
    if (flow.phase === 'gameOver') refreshBoard(null); // 온라인 순위표는 Reset과 무관하다
  });
  audio.onSettingsChange((s) => ui.syncAudio(s));

  const toggleMute = (): void => {
    ui.setMuted(audio.toggleMute());
  };
  ui.muteButton.addEventListener('click', () => {
    toggleMute();
    ui.muteButton.blur(); // 이후 스페이스가 버튼을 누르지 않게
  });
  // 키보드(Enter/Space로 버튼 활성화)로 누른 click만 처리. 포인터는 pointerdown에서 이미 처리됨(detail 0 = 키보드).
  ui.retryButton.addEventListener('click', (e) => {
    if (e.detail === 0) onTap();
  });
  ui.form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitScore();
    ui.input.blur();
  });

  // 리사이즈: window resize, iframe 크기 변경(ResizeObserver), 모바일 주소창/키보드(visualViewport)를 모두 받아
  // 프레임당 한 번만 처리한다(글로우 스프라이트 재생성 폭주 방지).
  let resizeDirty = false;
  const markResize = (): void => {
    resizeDirty = true;
  };
  window.addEventListener('resize', markResize);
  window.visualViewport?.addEventListener('resize', markResize);
  if (typeof ResizeObserver === 'function') new ResizeObserver(markResize).observe(canvas);

  // 폰트가 준비되면(실패/타임아웃 포함) UI를 보여준다. 게임 루프는 기다리지 않는다.
  void waitForFont().then(() => ui.show());

  // 일시정지: 탭이 숨겨지면 dt를 0으로 두고(게임/이펙트/입력 잠금 시간 모두 정지) 오디오를 멈춘다.
  const clock = new FrameClock(UI_CONFIG.maxFrameDt);
  const setPaused = (paused: boolean): void => {
    if (paused === clock.isPaused) return;
    if (paused) {
      clock.pause();
      audio.suspend();
    } else {
      clock.resume();
      audio.resume();
    }
  };
  document.addEventListener('visibilitychange', () => setPaused(document.hidden));
  window.addEventListener('pagehide', () => setPaused(true));
  window.addEventListener('pageshow', () => setPaused(document.hidden));
  if (document.hidden) setPaused(true);

  const frame = (now: number): void => {
    const dt = clock.tick(now);
    if (resizeDirty) {
      resizeDirty = false;
      renderer.resize();
    }
    logic.update(dt);
    logic.consumeEvents(onEvent);
    flow.update(dt);
    ui.setScore(logic.score);
    ui.setHudBest(hudBest(best.value, logic.score));
    renderer.update(dt);
    renderer.render();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
