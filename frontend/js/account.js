import { ensureGuestOrUserSession, apiFetch } from './api.js';
import { escapeHtml, logout, updateProfile } from './auth.js';
import { formatPaise } from './config.js';
import { initOfflineBanner, notify } from './notifications.js';
import { toggleTheme } from './theme.js';
import { mountBottomNav } from './components/bottom-nav.js';

export async function initAccountPage() {
  initOfflineBanner();
  const root = document.getElementById('account-root');
  const navEl = document.getElementById('mobile-bottom-nav');

  mountBottomNav(navEl, 'account');

  async function render() {
    try {
      const [session, jobsRes] = await Promise.all([
        ensureGuestOrUserSession(),
        apiFetch('/jobs').catch(() => ({ jobs: [] }))
      ]);

      const jobs = jobsRes.jobs || [];
      const paidStatuses = new Set(['QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED']);
      const totalPaise = jobs
        .filter((j) => paidStatuses.has(j.status))
        .reduce((acc, j) => acc + Number(j.total_amount_paise || 0), 0);

      const activeJob = jobs.find((j) => ['PRINTING', 'ASSIGNED', 'QUEUED', 'AWAITING_PAYMENT'].includes(j.status)) || jobs[0];
      mountBottomNav(navEl, 'account', { latestJobId: activeJob?.id || null });

      if (session?.authenticated && session.user) {
        const user = session.user;
        const name = user.fullName || user.email.split('@')[0];
        const initial = name.charAt(0).toUpperCase();
        const isAdmin = user.role === 'admin';
        const prefs = user.preferences || {};

        root.innerHTML = `
          <section class="stack-sm">
            <div class="row-between" style="justify-content:flex-start;gap:14px;">
              <div style="width:60px;height:60px;border-radius:50%;background:var(--primary);color:var(--primary-ink);display:grid;place-items:center;font-size:1.5rem;font-weight:800;flex-shrink:0;">
                ${escapeHtml(initial)}
              </div>
              <div style="min-width:0;">
                <h1 class="large-title" style="font-size:1.6rem;">${escapeHtml(name)}</h1>
                <div style="font-size:0.9rem;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;">${escapeHtml(user.email)}</div>
              </div>
            </div>
          </section>

          <!-- Black Summary Card -->
          <section class="card-dark stack-md">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
              <div>
                <div style="font-size:1.75rem;font-weight:800;line-height:1.1;">${jobs.length}</div>
                <div style="font-size:0.82rem;color:var(--text-on-dark-muted);margin-top:2px;">Total jobs</div>
              </div>
              <div>
                <div style="font-size:1.75rem;font-weight:800;line-height:1.1;color:var(--primary);">${formatPaise(totalPaise)}</div>
                <div style="font-size:0.82rem;color:var(--text-on-dark-muted);margin-top:2px;">Total spend</div>
              </div>
            </div>
            <div style="padding-top:10px;border-top:1px solid var(--border-dark);font-size:0.84rem;color:var(--text-on-dark-muted);">
              Default: ${(prefs.defaultColorMode || 'bw') === 'color' ? 'Colour' : 'B&W'} · ${escapeHtml(prefs.defaultPaperSize || 'A4')} · ${prefs.defaultDuplex ? 'Duplex' : 'Single-sided'}
            </div>
          </section>

          <!-- Actions List -->
          <section class="grouped-list">
            <a href="/history.html" class="grouped-row" style="text-decoration:none;">
              <span style="font-weight:600;">Print history</span>
              <span style="color:var(--text-secondary);font-weight:700;">›</span>
            </a>
            <button id="toggle-prefs-btn" type="button" class="grouped-row" style="width:100%;background:transparent;border:none;border-bottom:1px solid var(--border);text-align:left;cursor:pointer;">
              <span style="font-weight:600;">Print preferences</span>
              <span style="color:var(--text-secondary);font-weight:700;">Edit</span>
            </button>
            <button id="account-theme-row" type="button" class="grouped-row" style="width:100%;background:transparent;border:none;border-bottom:1px solid var(--border);text-align:left;cursor:pointer;">
              <span style="font-weight:600;">Theme</span>
              <span id="account-theme-label" style="color:var(--primary);font-weight:700;">Light</span>
            </button>
            ${isAdmin ? `
              <a href="/admin/index.html" class="grouped-row" style="text-decoration:none;">
                <span style="font-weight:600;">Admin dashboard</span>
                <span style="color:var(--primary);font-weight:700;">Open ›</span>
              </a>
            ` : ''}
          </section>

          <!-- Expandable Preferences Form -->
          <form id="profile-form" class="card stack-md" style="display:none;">
            <div class="field">
              <label class="field-label" for="fullName">Full Name</label>
              <input id="fullName" class="input" type="text" value="${escapeHtml(user.fullName || '')}" />
            </div>
            <div class="field">
              <label class="field-label" for="defaultColorMode">Default Colour Mode</label>
              <select id="defaultColorMode" class="select">
                <option value="bw" ${prefs.defaultColorMode !== 'color' ? 'selected' : ''}>Black & White</option>
                <option value="color" ${prefs.defaultColorMode === 'color' ? 'selected' : ''}>Colour</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label" for="defaultPaperSize">Default Paper Size</label>
              <select id="defaultPaperSize" class="select">
                <option value="A4" ${prefs.defaultPaperSize === 'A4' || !prefs.defaultPaperSize ? 'selected' : ''}>A4</option>
                <option value="A3" ${prefs.defaultPaperSize === 'A3' ? 'selected' : ''}>A3</option>
                <option value="Letter" ${prefs.defaultPaperSize === 'Letter' ? 'selected' : ''}>Letter</option>
              </select>
            </div>
            <label style="display:flex;align-items:center;gap:10px;min-height:44px;cursor:pointer;">
              <input id="defaultDuplex" type="checkbox" style="width:20px;height:20px;" ${prefs.defaultDuplex ? 'checked' : ''} />
              <span>Prefer double-sided (duplex)</span>
            </label>
            <button type="submit" class="btn btn-primary btn-block">Save Preferences</button>
          </form>

          <button id="logout-btn" type="button" class="btn btn-dark btn-block">Log out</button>
        `;

        const themeLabelEl = document.getElementById('account-theme-label');
        const syncThemeLabel = () => {
          themeLabelEl.textContent = (document.documentElement.getAttribute('data-theme') || 'light') === 'dark' ? 'Dark' : 'Light';
        };
        syncThemeLabel();

        document.getElementById('account-theme-row').addEventListener('click', () => {
          toggleTheme();
          syncThemeLabel();
        });

        const formEl = document.getElementById('profile-form');
        document.getElementById('toggle-prefs-btn').addEventListener('click', () => {
          formEl.style.display = formEl.style.display === 'none' ? 'flex' : 'none';
        });

        formEl.addEventListener('submit', async (e) => {
          e.preventDefault();
          await updateProfile({
            fullName: document.getElementById('fullName').value,
            defaultColorMode: document.getElementById('defaultColorMode').value,
            defaultPaperSize: document.getElementById('defaultPaperSize').value,
            defaultDuplex: document.getElementById('defaultDuplex').checked
          });
          notify('SUCCESS', 'Settings saved', 'Your default printing preferences were updated.');
          await render();
        });

        document.getElementById('logout-btn').addEventListener('click', async () => {
          await logout();
          window.location.href = '/welcome.html';
        });
      } else {
        // Guest Account View
        root.innerHTML = `
          <section class="stack-sm">
            <div class="row-between" style="justify-content:flex-start;gap:14px;">
              <div style="width:60px;height:60px;border-radius:50%;background:var(--surface-dark);color:var(--text-on-dark);display:grid;place-items:center;font-size:1.45rem;font-weight:800;flex-shrink:0;">
                G
              </div>
              <div>
                <h1 class="large-title" style="font-size:1.6rem;">Guest Account</h1>
                <div style="font-size:0.9rem;color:var(--text-secondary);">Temporary browser session</div>
              </div>
            </div>
          </section>

          <section class="card stack-sm">
            <strong style="font-size:0.98rem;">Session-only history</strong>
            <p style="font-size:0.9rem;color:var(--text-secondary);">
              Guest print history and receipts last only for this session. Create a free account or log in to keep your print history and save default print settings.
            </p>
          </section>

          <section class="card-dark" style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
            <div>
              <div style="font-size:1.75rem;font-weight:800;line-height:1.1;">${jobs.length}</div>
              <div style="font-size:0.82rem;color:var(--text-on-dark-muted);margin-top:2px;">Session jobs</div>
            </div>
            <div>
              <div style="font-size:1.75rem;font-weight:800;line-height:1.1;color:var(--primary);">${formatPaise(totalPaise)}</div>
              <div style="font-size:0.82rem;color:var(--text-on-dark-muted);margin-top:2px;">Session spend</div>
            </div>
          </section>

          <div class="stack-sm">
            <a href="/register.html" class="btn btn-primary btn-block" style="min-height:50px;font-weight:700;">Create account</a>
            <a href="/login.html" class="btn btn-dark btn-block" style="min-height:50px;">Log in</a>
          </div>

          <section class="grouped-list">
            <a href="/history.html" class="grouped-row" style="text-decoration:none;">
              <span style="font-weight:600;">Session print history</span>
              <span style="color:var(--text-secondary);font-weight:700;">›</span>
            </a>
            <button id="guest-theme-row" type="button" class="grouped-row" style="width:100%;background:transparent;border:none;text-align:left;cursor:pointer;">
              <span style="font-weight:600;">Theme</span>
              <span id="guest-theme-label" style="color:var(--primary);font-weight:700;">Light</span>
            </button>
          </section>
        `;

        const themeLabelEl = document.getElementById('guest-theme-label');
        const syncThemeLabel = () => {
          themeLabelEl.textContent = (document.documentElement.getAttribute('data-theme') || 'light') === 'dark' ? 'Dark' : 'Light';
        };
        syncThemeLabel();

        document.getElementById('guest-theme-row').addEventListener('click', () => {
          toggleTheme();
          syncThemeLabel();
        });
      }
    } catch (err) {
      root.innerHTML = `
        <div class="card stack-md" style="border-color:var(--error);">
          <strong style="color:var(--error);">Could not load account</strong>
          <p style="font-size:0.9rem;color:var(--text-secondary);">${escapeHtml(err.message || 'Please check your connection and try again.')}</p>
          <button id="retry-account-btn" type="button" class="btn btn-dark">Retry</button>
        </div>
      `;
      document.getElementById('retry-account-btn').addEventListener('click', render);
    }
  }

  await render();
}
