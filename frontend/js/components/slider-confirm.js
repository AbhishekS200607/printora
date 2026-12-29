/**
 * Slide-to-confirm control matching the reference emerald pill slider:
 * - Smooth draggable thumb with progress fill
 * - Snaps back when incomplete
 * - Prevents accidental and duplicate submissions
 * - Includes an accessible alternative confirmation button
 */
export function mountSliderConfirm(container, { label = 'Slide to confirm', onConfirm }) {
  container.innerHTML = `
    <div class="stack-sm">
      <div class="slider-confirm" role="group" aria-label="${label}">
        <div class="slider-fill"></div>
        <div class="slider-label">${label}</div>
        <div class="slider-thumb" tabindex="0" role="slider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="${label}">→</div>
      </div>
      <button type="button" class="btn btn-ghost btn-block" style="min-height:38px;font-size:0.85rem;" data-accessible-confirm>
        Or tap here to confirm order
      </button>
    </div>
  `;

  const track = container.querySelector('.slider-confirm');
  const fill = container.querySelector('.slider-fill');
  const thumb = container.querySelector('.slider-thumb');
  const labelEl = container.querySelector('.slider-label');
  const accessibleBtn = container.querySelector('[data-accessible-confirm]');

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
    accessibleBtn.disabled = true;
    labelEl.textContent = 'Creating order...';
    thumb.textContent = '✓';
    try {
      await onConfirm?.();
    } catch {
      reset();
    }
  }

  function reset() {
    submitting = false;
    accessibleBtn.disabled = false;
    labelEl.textContent = label;
    thumb.textContent = '→';
    thumb.style.transition = 'transform 180ms ease';
    fill.style.transition = 'width 180ms ease';
    setProgress(0);
    setTimeout(() => {
      thumb.style.transition = '';
      fill.style.transition = '';
    }, 200);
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

  thumb.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerConfirm();
    }
  });

  accessibleBtn.addEventListener('click', triggerConfirm);

  return { reset };
}
