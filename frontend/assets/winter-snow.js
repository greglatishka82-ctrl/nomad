/* GREENTIME — animated falling snow for test.greentime.luxe only */
(function () {
  'use strict';
  var host = document.querySelector('.winter-snow');
  if (!host || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var COUNT = 70;
  var glyphs = ['❄', '❅', '❆', '•'];
  var frag = document.createDocumentFragment();

  for (var i = 0; i < COUNT; i++) {
    var f = document.createElement('span');
    f.className = 'flake';
    f.textContent = glyphs[Math.floor(Math.random() * glyphs.length)];
    var size = 8 + Math.random() * 18;
    f.style.setProperty('--x', (Math.random() * 100).toFixed(2) + 'vw');
    f.style.setProperty('--s', size.toFixed(1) + 'px');
    f.style.setProperty('--d', (9 + Math.random() * 14).toFixed(1) + 's');
    f.style.setProperty('--delay', (-Math.random() * 22).toFixed(1) + 's');
    f.style.setProperty('--o', (0.35 + Math.random() * 0.5).toFixed(2));
    f.style.setProperty('--drift', ((Math.random() - 0.5) * 180).toFixed(0) + 'px');
    frag.appendChild(f);
  }
  host.appendChild(frag);
})();
