(() => {
  const container = document.querySelector('.dropDownContainer');
  const oldToggle = document.getElementById('dropDownToggle');
  const content = document.getElementById('dropDownContent');
  if (!container || !oldToggle || !content) return;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = oldToggle.id;
  toggle.className = oldToggle.className;
  toggle.append(...oldToggle.childNodes);
  oldToggle.replaceWith(toggle);
  toggle.setAttribute('aria-label', 'Main navigation');
  toggle.setAttribute('aria-controls', content.id);
  const arrow = document.getElementById('dropDownArrow');
  if (arrow) arrow.alt = '';
  function setOpen(open) {
    container.classList.toggle('closed', !open);
    toggle.setAttribute('aria-expanded', String(open));
    content.inert = !open;
    arrow?.classList.toggle('flipped', open);
  }
  setOpen(false);
  toggle.addEventListener('click', () => setOpen(container.classList.contains('closed')));
  document.addEventListener('click', event => {
    if (!container.contains(event.target)) setOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !container.classList.contains('closed')) {
      setOpen(false);
      toggle.focus();
    }
  });
})();
