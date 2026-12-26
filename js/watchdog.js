// Foreground-aware timeout for stream resolution. iOS suspends a hidden PWA:
// a pending resolve can sit while the app is backgrounded and finish the
// instant it returns to the foreground. Pausing the watchdog while hidden and
// restarting its full window on visible keeps that suspension from counting
// as "no stream" time, while a genuinely dead resolve still skips in the
// foreground.
export function createWatchdog({ ms, onTimeout, isHidden = () => false } = {}) {
  const delay = Math.max(1, Number(ms) || 0);
  let timer = null;
  let stopped = false;
  let paused = false;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const fire = () => {
    timer = null;
    if (stopped || paused) return;
    if (isHidden()) return;
    stopped = true;
    if (typeof onTimeout === 'function') onTimeout();
  };
  const arm = () => {
    if (stopped || paused || timer || isHidden()) return;
    timer = setTimeout(fire, delay);
  };
  const pause = () => {
    if (stopped) return;
    paused = true;
    clear();
  };
  const resume = () => {
    if (stopped || isHidden()) return;
    if (timer && !paused) return;
    paused = false;
    clear();
    arm();
  };
  const stop = () => {
    stopped = true;
    clear();
  };

  arm();
  return {
    pause,
    resume,
    stop,
    get active() {
      return !stopped;
    },
  };
}
