/**
 * Renders the white pill bottom nav (Home, My Jobs, Status, Account)
 * with a 250ms sliding orange circle active indicator and a separate round orange "+" button.
 */
export function mountBottomNav(container, activeTab = 'home', { latestJobId = null } = {}) {
  if (!container) return;
  const statusHref = latestJobId
    ? `/status.html?jobId=${encodeURIComponent(latestJobId)}`
    : '/history.html';

  const tabIndex = { home: 0, jobs: 1, status: 2, account: 3 }[activeTab] ?? 0;

  container.className = 'mobile-tab-bar';
  container.setAttribute('aria-label', 'Primary Mobile Navigation');
  container.innerHTML = `
    <div class="mobile-nav-pill" style="--active-idx:${tabIndex};">
      <span class="mobile-nav-indicator" aria-hidden="true"></span>
      <a href="/index.html" class="mobile-tab-item ${activeTab === 'home' ? 'active' : ''}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          <polyline points="9 22 9 12 15 12 15 22"/>
        </svg>
        <span>Home</span>
      </a>
      <a href="/history.html" class="mobile-tab-item ${activeTab === 'jobs' ? 'active' : ''}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3"/>
          <line x1="7" y1="9" x2="17" y2="9"/>
          <line x1="7" y1="13" x2="14" y2="13"/>
        </svg>
        <span>My Jobs</span>
      </a>
      <a href="${statusHref}" class="mobile-tab-item ${activeTab === 'status' ? 'active' : ''}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/>
          <polyline points="12 6 12 12 16 14"/>
        </svg>
        <span>Status</span>
      </a>
      <a href="/profile.html" class="mobile-tab-item ${activeTab === 'account' ? 'active' : ''}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
          <circle cx="12" cy="7" r="4"/>
        </svg>
        <span>Account</span>
      </a>
    </div>
    <a href="/upload.html" class="mobile-tab-fab" aria-label="Upload PDF to print">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="12" y1="5" x2="12" y2="19"/>
        <line x1="5" y1="12" x2="19" y2="12"/>
      </svg>
    </a>
  `;
}
