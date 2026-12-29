/**
 * Glassmorphic Slide-to-Confirm control:
 * - Glass track, round draggable knob, animated shimmer text
 * - Confirms only past 90%, otherwise springs back smoothly
 * - Shows loading spinner then animated check mark, preventing double submission
 * - Full keyboard (Enter/Space/ArrowRight) and screen-reader support
 */
export function mountSliderConfirm(container, { label = 'Slide to confirm', onConfirm }) {
  container.innerHTML = `
    <div class="slider-confirm" role="group" aria-label="Confirm order">
      <div class="slider-fill"></div>
      <div class="slider-label">${label}</div>
      <div class="slider-thumb" tabindex="0" role="slider"
           aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"
           aria-label="Confirm order">→</div>
    </div>
    <div class="sr-only" aria-live="polite" data-slider-live></div>
  `;

  const track = container.querySelector('.slider-confirm');
  const fill = container.querySelector('.slider-fill');
  const thumb = container.querySelector('.slider-thumb');
  const labelEl = container.querySelector('.slider-label');
  const liveEl = container.querySelector('[data-slider-live]');

  let dragging = false;
  let submitting = false;
  let startX = 0;
  let maxTravel = 0;

  function setProgress(px) {
    const clamped = Math.max(0, Math.min(px, maxTravel));
    const pct = maxTravel > 0 ? Math.round((clamped / maxTravel) * 100) : 0;
    thumb.style.transform = `translateX(${clamped}px)`;
    fill.style.width = `${pct}%`;
    thumb.setAttribute('aria-valuenow', String(pct));
    return pct;
  }

  async function triggerConfirm() {
    if (submitting) return;
    submitting = true;
    labelEl.style.color = 'var(--text)';
    labelEl.textContent = 'Confirming order...';
    thumb.innerHTML = '<span class="spinner-ring" style="width:20px;height:20px;border-color:rgba(20,20,20,0.25);border-top-color:#141414;"></span>';
    liveEl.textContent = 'Confirming your print order, please wait.';
    try {
      await onConfirm?.();
      thumb.innerHTML = '✓';
      labelEl.textContent = 'Order confirmed';
      liveEl.textContent = 'Order confirmed.';
    } catch {
      reset();
    }
  }

  function reset() {
    submitting = false;
    labelEl.style.color = '';
    labelEl.textContent = label;
    thumb.textContent = '→';
    thumb.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
    fill.style.transition = 'width 240ms cubic-bezier(0.22, 1, 0.36, 1)';
    setProgress(0);
    setTimeout(() => {
      thumb.style.transition = '';
      fill.style.transition = '';
    }, 260);
  }

  thumb.addEventListener('pointerdown', (e) => {
    if (submitting) return;
    dragging = true;
    maxTravel = track.clientWidth - thumb.clientWidth - 10;
    startX = e.clientX;
    thumb.setPointerCapture(e.pointerId);
  });

  thumb.addEventListener('pointermove', (e) => {
    if (!dragging || submitting) return;
    const pct = setProgress(e.clientX - startX);
    if (pct >= 90) {
      dragging = false;
      setProgress(maxTravel);
      triggerConfirm();
    }
  });

  thumb.addEventListener('pointerup', () => {
    if (!dragging || submitting) return;
    dragging = false;
    reset();
  });

  thumb.addEventListener('pointercancel', () => {
    if (!dragging || submitting) return;
    dragging = false;
    reset();
  });

  thumb.addEventListener('keydown', (e) => {
    if (submitting) return;
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') {
      e.preventDefault();
      maxTravel = track.clientWidth - thumb.clientWidth - 10;
      setProgress(maxTravel);
      triggerConfirm();
    }
  });

  return { reset };
}
