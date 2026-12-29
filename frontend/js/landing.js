import { apiFetch } from './api.js';
import { escapeHtml } from './auth.js';
import { formatPaise } from './config.js';
import { renderQrSvg } from './components/qr.js';

export async function initLandingPage() {
  // Programmatic QR in "Scan and print" bento card linking to /index.html
  const qrEl = document.getElementById('landing-app-qr');
  if (qrEl) {
    const appUrl = `${window.location.origin}/index.html`;
    qrEl.innerHTML = renderQrSvg(appUrl, { sizePx: 120, fg: '#1E1E1E', bg: '#FFFFFF' });
  }

  // Live Pricing from /api/pricing with loading & error states
  const pricingGrid = document.getElementById('landing-pricing-grid');
  async function loadPricing() {
    if (!pricingGrid) return;
    pricingGrid.innerHTML = Array.from({ length: 3 }).map(() => `
      <div class="card">
        <div style="height:20px;width:55%;background:#EDE8E4;border-radius:8px;margin-bottom:10px;"></div>
        <div style="height:14px;width:40%;background:#EDE8E4;border-radius:8px;"></div>
      </div>
    `).join('');

    try {
      const { rules = [] } = await apiFetch('/pricing');
      if (!rules.length) {
        pricingGrid.innerHTML = `<div class="card" style="grid-column:1/-1;">No pricing rules configured yet.</div>`;
        return;
      }
      pricingGrid.innerHTML = rules.map((r) => `
        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px;">
            <strong style="font-size:1.05rem;">${escapeHtml(r.paper_size)} · ${r.color_mode === 'color' ? 'Colour' : 'B&W'}</strong>
            <strong style="font-size:1.25rem;color:var(--orange);">${formatPaise(r.price_per_page_paise)}/pg</strong>
          </div>
          <div style="font-size:0.86rem;color:var(--muted);">
            Double-sided discount: ${Number(r.duplex_discount_percent || 0)}%
          </div>
        </div>
      `).join('');
    } catch (err) {
      pricingGrid.innerHTML = `
        <div class="card" style="grid-column:1/-1;border-color:#DC2626;">
          <strong style="color:#DC2626;">Could not load live pricing</strong>
          <p style="font-size:0.9rem;color:var(--muted);margin:6px 0 12px;">${escapeHtml(err.message || 'Network error')}</p>
          <button id="retry-pricing-btn" type="button" class="btn btn-orange">Retry</button>
        </div>
      `;
      document.getElementById('retry-pricing-btn')?.addEventListener('click', loadPricing);
    }
  }

  // Gentle scroll reveal + active nav highlight
  const sections = Array.from(document.querySelectorAll('.reveal'));
  const navLinks = Array.from(document.querySelectorAll('.nav-link[href^="#"]'));
  if ('IntersectionObserver' in window) {
    const revealObs = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('in-view');
          const id = `#${entry.target.id}`;
          if (entry.target.id) {
            navLinks.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === id));
          }
        }
      });
    }, { threshold: 0.12 });
    sections.forEach((el) => revealObs.observe(el));
  } else {
    sections.forEach((el) => el.classList.add('in-view'));
  }

  await loadPricing();
}
