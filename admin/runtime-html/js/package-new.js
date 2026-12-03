/* Новый блок выпуска пакета: количество занятий и сумма.
   Существующий блок с временем занятия не изменяется. */
(() => {
  'use strict';

  const CARD_ID = 'new-package-card';
  let lastMessage = '';

  function cardHtml() {
    return `
      <div class="card-header"><div class="card-title">📦 Выпуск пакета: количество и сумма</div></div>
      <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:12px;">
        <div class="form-group"><label>Количество занятий</label>
          <input id="new-pkg-count" type="number" min="1" class="form-control" value="6"></div>
        <div class="form-group"><label>Сумма, ₸</label>
          <input id="new-pkg-price" type="number" min="1" class="form-control" placeholder="35000"></div>
        <div class="form-group"><label>Срок действия, дней</label>
          <input id="new-pkg-days" type="number" min="1" class="form-control" value="30"></div>
      </div>
      <button class="btn btn-primary" id="new-pkg-create">Выпустить пакет</button>
      <div id="new-pkg-result" style="margin-top:12px">${lastMessage}</div>`;
  }

  async function createPackage() {
    const countInput = document.getElementById('new-pkg-count');
    const priceInput = document.getElementById('new-pkg-price');
    const daysInput = document.getElementById('new-pkg-days');
    const result = document.getElementById('new-pkg-result');
    if (!countInput || !priceInput || !daysInput || !result) return;

    const count = parseInt(countInput.value, 10);
    const price = parseInt(priceInput.value, 10);
    const days = parseInt(daysInput.value, 10);

    if (!Number.isFinite(count) || count <= 0) {
      result.innerHTML = '<div class="alert alert-error">Укажите количество занятий больше 0</div>';
      return;
    }
    if (!Number.isFinite(price) || price <= 0) {
      result.innerHTML = '<div class="alert alert-error">Укажите сумму больше 0</div>';
      return;
    }
    if (!Number.isFinite(days) || days <= 0) {
      result.innerHTML = '<div class="alert alert-error">Укажите срок действия больше 0 дней</div>';
      return;
    }

    result.innerHTML = '<div style="color:var(--text-secondary)">Выпускаем…</div>';
    try {
      const resp = await fetch('/api/admin/packages', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Пакет ${count} занятий`,
          sessions_count: count,
          price: price,
          validity_days: days,
          description: null,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.detail || 'Не удалось выпустить пакет');
      lastMessage =
        '<div class="alert alert-success">Пакет выпущен. Код: <strong>' +
        String(data.code || '') +
        '</strong></div>';
      result.innerHTML = lastMessage;
      priceInput.value = '';
      refreshList();
    } catch (e) {
      lastMessage = '';
      result.innerHTML = '<div class="alert alert-error">' + (e.message || 'Ошибка') + '</div>';
    }
  }

  function refreshList() {
    const nav = document.querySelector('[data-page="packages"]');
    if (nav) {
      nav.click();
      setTimeout(mount, 400);
    }
  }

  // В карточке пакета не показываем упоминание того, чего в пакете нет.
  function cleanPackageCards() {
    document.querySelectorAll('#packages-list .package-card p').forEach((el) => {
      const text = el.textContent || '';
      if (text.indexOf('без бонусного экзамена') === -1) return;
      el.textContent = text
        .replace(' · без бонусного экзамена', '')
        .replace('без бонусного экзамена · ', '')
        .replace('без бонусного экзамена', '');
    });
  }

  // В карточке показываем реальный срок пакета у клиента, а не число дней из пакета.
  async function showRealExpiry() {
    let list = [];
    try {
      const resp = await fetch('/api/admin/packages', { credentials: 'include' });
      if (!resp.ok) return;
      list = await resp.json();
    } catch (e) {
      return;
    }
    const byCode = {};
    (list || []).forEach((p) => {
      if (p && p.code) byCode[String(p.code)] = p;
    });

    document.querySelectorAll('#packages-list .package-card').forEach((card) => {
      const codeEl = card.querySelector('h3 code');
      if (!codeEl) return;
      const pkg = byCode[codeEl.textContent.trim()];
      if (!pkg || !pkg.assigned_expires_at) return;
      const date = new Date(pkg.assigned_expires_at);
      if (isNaN(date.getTime())) return;
      const pretty =
        String(date.getDate()).padStart(2, '0') + '.' +
        String(date.getMonth() + 1).padStart(2, '0') + '.' +
        date.getFullYear();
      const p = card.querySelector('p');
      if (!p) return;
      const text = p.textContent || '';
      if (text.indexOf('до ' + pretty) !== -1) return;
      p.textContent = text.replace(/\d+\s*дней/, 'до ' + pretty);
    });
  }

  function mount() {
    const page = document.getElementById('page-packages');
    if (!page) return;
    if (document.getElementById(CARD_ID)) return;

    const card = document.createElement('div');
    card.className = 'card';
    card.id = CARD_ID;
    card.style.marginBottom = '20px';
    card.innerHTML = cardHtml();

    const release = document.getElementById('package-release-card');
    if (release && release.parentNode === page) {
      page.insertBefore(card, release.nextSibling);
    } else {
      page.insertBefore(card, page.firstChild);
    }

    const button = document.getElementById('new-pkg-create');
    if (button) button.addEventListener('click', createPackage);
    cleanPackageCards();
    showRealExpiry();
  }

  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-page="packages"]')) setTimeout(mount, 300);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(mount, 900));
  } else {
    setTimeout(mount, 900);
  }
  setTimeout(mount, 2000);

  // Если админка перерисовывает страницу — возвращаем блок на место.
  const observer = new MutationObserver(() => {
    const page = document.getElementById('page-packages');
    if (!page || !page.classList.contains('active')) return;
    if (!document.getElementById(CARD_ID)) mount();
    cleanPackageCards();
    showRealExpiry();
  });
  const startObserver = () => {
    const page = document.getElementById('page-packages');
    if (page) observer.observe(page, { childList: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(startObserver, 1000));
  } else {
    setTimeout(startObserver, 1000);
  }
})();
