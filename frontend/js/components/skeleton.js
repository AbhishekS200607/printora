export function renderSkeletonCards(container, count = 3) {
  container.innerHTML = Array.from({ length: count }).map(() => `
    <div class="card stack-sm">
      <div class="skeleton" style="height:20px;width:55%;"></div>
      <div class="skeleton" style="height:14px;width:80%;"></div>
      <div class="skeleton" style="height:38px;width:100%;margin-top:6px;"></div>
    </div>
  `).join('');
}
