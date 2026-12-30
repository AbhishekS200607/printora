export function openBottomSheet({ title, contentEl, content }) {
  const bodyEl = contentEl || content;
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop open';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  const sheet = document.createElement('div');
  sheet.className = 'bottom-sheet sheet-enter stack-md';

  const handle = document.createElement('div');
  handle.className = 'sheet-handle';

  const header = document.createElement('div');
  header.className = 'row-between';
  header.innerHTML = `<h3 style="font-size:1.125rem;font-weight:700;">${title}</h3>`;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost';
  closeBtn.textContent = 'Close';
  header.appendChild(closeBtn);

  sheet.append(handle, header, bodyEl || document.createTextNode(''));
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  // Drag-to-dismiss touch support
  let startY = 0;
  handle.addEventListener('touchstart', (e) => {
    startY = e.touches[0].clientY;
  }, { passive: true });
  handle.addEventListener('touchend', (e) => {
    const delta = e.changedTouches[0].clientY - startY;
    if (delta > 60) close();
  });

  return { close };
}
