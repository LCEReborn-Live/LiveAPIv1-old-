/* Navigation based on neoStudiosLCE's neoLegacy site, AGPL-3.0. */
(() => {
  const header = document.getElementById('navbar');
  const updateHeader = () => header?.classList.toggle('expanded', window.scrollY < 12);
  window.addEventListener('scroll', updateHeader, { passive: true });
  updateHeader();
  const dialog = document.getElementById('screenshot-dialog');
  if (!dialog) return;
  for (const link of document.querySelectorAll('[data-screenshot]')) link.addEventListener('click', event => {
    event.preventDefault();
    const source = link.querySelector('img');
    const image = dialog.querySelector('img');
    image.src = link.href; image.alt = source.alt;
    dialog.querySelector('p').textContent = source.alt;
    dialog.showModal();
  });
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
})();
