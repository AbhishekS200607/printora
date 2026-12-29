export function showModal({ title, bodyHtml, confirmText = 'Confirm', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop open';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    const dialog = document.createElement('div');
    dialog.className = 'modal-dialog page-enter stack-md';
    dialog.innerHTML = `
      <h2 style="font-size:1.2rem;font-weight:700;">${title}</h2>
      <div style="color:var(--text-secondary);">${bodyHtml}</div>
      <div class="row-between" style="justify-content:flex-end;">
        <button type="button" class="btn btn-secondary" data-action="cancel">${cancelText}</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm">${confirmText}</button>
      </div>
    `;

    const cleanup = (result) => {
      backdrop.remove();
      resolve(result);
    };

    dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => cleanup(false));
    dialog.querySelector('[data-action="confirm"]').addEventListener('click', () => cleanup(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) cleanup(false);
    });

    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
  });
}
