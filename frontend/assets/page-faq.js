(() => {
  const box = document.querySelector('#faq .faq');
  if (!box) return;
  const esc = v => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  fetch('/api/page-faq?url=' + encodeURIComponent(location.pathname), { headers: { Accept: 'application/json' } })
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (!data || !Array.isArray(data.items) || !data.items.length) return;
      box.innerHTML = data.items.map(it =>
        '<details class="faq__item"><summary class="faq__q">' + esc(it.question) +
        '</summary><p class="faq__a">' + esc(it.answer) + '</p></details>'
      ).join('');

      document.querySelectorAll('script[type="application/ld+json"]').forEach(tag => {
        let json;
        try { json = JSON.parse(tag.textContent); } catch (e) { return; }
        const walk = node => {
          if (!node || typeof node !== 'object') return false;
          if (Array.isArray(node)) return node.some(walk);
          if (node['@type'] === 'FAQPage') {
            node.mainEntity = data.items.map(it => ({
              '@type': 'Question',
              name: it.question,
              acceptedAnswer: { '@type': 'Answer', text: it.answer },
            }));
            return true;
          }
          return Object.keys(node).some(k => walk(node[k]));
        };
        if (walk(json)) tag.textContent = JSON.stringify(json);
      });
    })
    .catch(() => {});
})();
