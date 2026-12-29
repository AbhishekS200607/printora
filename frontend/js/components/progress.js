export function renderProgress(container, percent, label = '') {
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  container.innerHTML = `
    <div class="stack-sm">
      <div class="row-between" style="font-size:0.875rem;color:var(--text-secondary);">
        <span>${label}</span>
        <strong>${pct}%</strong>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-bar" style="width:${pct}%"></div>
      </div>
    </div>
  `;
}
