const box = document.getElementById('site-traffic');
if (box) {
  const fresh = document.createElement('div');
  fresh.id = 'site-traffic';
  box.replaceWith(fresh);

  const state = { days: 30, seq: 0 };

  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[char]));

  const num = (value) => Number(value || 0).toLocaleString('ru-RU');

  const sourceLabel = (value) => ({
    direct: 'Прямой / не определён',
    '2gis': '2ГИС',
    instagram: 'Instagram',
    tiktok: 'TikTok',
    yandex: 'Яндекс',
    google: 'Google',
    telegram: 'Telegram',
    whatsapp: 'WhatsApp',
    mobile: 'Телефон',
    desktop: 'Компьютер',
    tablet: 'Планшет',
    button: 'Кнопка',
    internal: 'Переход по сайту',
    external: 'Внешняя ссылка',
  }[value] || value);

  function table(headers, rows) {
    const body = rows.length
      ? rows.map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${headers.length}">За этот период данных пока нет</td></tr>`;
    return `<div class="traffic-table"><table class="data-table"><thead><tr>${headers.map((header) => `<th>${esc(header)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  function statCards(cards) {
    return `<div class="traffic-stats">${cards.map((card) => `
      <div class="stat-card analytics-channel-card traffic-stat ${card.kind || 'visitors'}">
        <div class="stat-header"><span class="stat-title">${esc(card.title)}</span><span class="stat-icon" aria-hidden="true">${esc(card.icon || '')}</span></div>
        <div class="stat-value">${num(card.value)}</div>
        <div class="stat-trend">${esc(card.hint || '')}</div>
      </div>`).join('')}</div>`;
  }

  function section(title, body) {
    return `<section class="card"><h3>${esc(title)}</h3>${body}</section>`;
  }

  function unavailable(message) {
    return `<div class="traffic-unavailable">${esc(message || 'Данные пока недоступны')}</div>`;
  }

  function block(tone, badge, title, hint, content) {
    return `<section class="traffic-block traffic-block--${tone}">
      <div class="traffic-block__head">
        <div class="traffic-block__title"><span class="traffic-block__badge">${esc(badge)}</span><h3>${esc(title)}</h3></div>
        <span class="traffic-block__hint">${esc(hint)}</span>
      </div>
      <div class="traffic-block__body">${content}</div>
    </section>`;
  }

  function renderOwn(data) {
    if (!data || data.available === false) return unavailable(data && data.error);
    const totals = data.totals || {};
    const transitions = Number(totals.whatsapp || 0) + Number(totals.telegram || 0);
    const cards = [
      { title: 'Посетители', value: totals.visitors, icon: '👥', hint: 'уникальных браузеров', kind: 'visitors' },
      { title: 'Просмотры', value: totals.views, icon: '👁', hint: 'всего страниц', kind: 'time' },
      { title: 'Сеансы', value: totals.sessions, icon: '◷', hint: 'визитов на сайт', kind: 'telegram' },
      { title: 'Переходы', value: transitions, icon: '💬', hint: 'WhatsApp и Telegram', kind: 'whatsapp' },
    ];
    const daily = (data.daily || []).slice().reverse().map((row) => [row.day, num(row.visitors), num(row.sessions), num(row.views)]);
    const pages = (data.pages || []).map((row) => [row.name, num(row.count), num(row.sessions)]);
    const sources = (data.sources || []).map((row) => [sourceLabel(row.name), num(row.sessions), num(row.whatsapp), num(row.telegram)]);
    const devices = (data.device || []).map((row) => [sourceLabel(row.name), num(row.count), num(row.sessions)]);
    const clicks = (data.clicks || []).map((row) => [row.label || 'Без названия', sourceLabel(row.target), num(row.count)]);
    const scroll = (data.scroll || []).map((row) => [`${row.value}%`, num(row.sessions)]);

    return `${statCards(cards)}
      <div class="traffic-grid">
        ${section('Дни', table(['Дата', 'Посетители', 'Сеансы', 'Просмотры'], daily))}
        ${section('Страницы', table(['Страница', 'Просмотры', 'Сеансы'], pages))}
        ${section('Источники', table(['Источник', 'Сеансы', 'WhatsApp', 'Telegram'], sources))}
        ${section('Устройства', table(['Устройство', 'Просмотры', 'Сеансы'], devices))}
        ${section('Нажатия на ссылки и кнопки', table(['Элемент', 'Тип', 'Нажатия'], clicks))}
        ${section('Глубина прокрутки', table(['До отметки', 'Сеансы'], scroll))}
      </div>`;
  }

  function renderExternal(data, tone) {
    if (!data || data.available === false) return unavailable(data && data.error);
    const totals = data.totals || {};
    const pagesCount = (data.pages || []).length;
    const cards = [
      { title: tone === 'yandex' ? 'Визиты' : 'Сеансы', value: totals.visits, icon: '◷', hint: 'за выбранный период', kind: 'visitors' },
      { title: 'Посетители', value: totals.users, icon: '👥', hint: 'уникальных пользователей', kind: 'telegram' },
      { title: 'Просмотры', value: totals.views, icon: '👁', hint: 'всего страниц', kind: 'time' },
      { title: 'Страницы', value: pagesCount, icon: '▤', hint: 'попали в отчёт', kind: 'whatsapp' },
    ];
    const daily = (data.daily || []).slice().reverse().map((row) => [row.day, num(row.visits), num(row.users), num(row.views)]);
    const sources = (data.sources || []).map((row) => [row.name, num(row.value)]);
    const pages = (data.pages || []).map((row) => [row.name, num(row.value)]);
    const devices = (data.devices || []).map((row) => [row.name, num(row.value)]);

    return `${statCards(cards)}
      <div class="traffic-grid">
        ${section('Дни', table(['Дата', tone === 'yandex' ? 'Визиты' : 'Сеансы', 'Посетители', 'Просмотры'], daily))}
        ${section('Источники', table(['Источник', tone === 'yandex' ? 'Визиты' : 'Сеансы'], sources))}
        ${section('Страницы', table(['Страница', 'Просмотры'], pages))}
        ${section('Устройства', table(['Устройство', tone === 'yandex' ? 'Визиты' : 'Сеансы'], devices))}
      </div>`;
  }

  function shell() {
    fresh.innerHTML = `<div class="traffic-head">
      <div><h2>Посещаемость сайта</h2><p>Наш учёт, Яндекс Метрика и Google Analytics — отдельными блоками</p></div>
      <label>Период <select id="traffic-period">
        <option value="1">Сегодня и последние 24 часа</option>
        <option value="7">7 дней</option>
        <option value="30" selected>30 дней</option>
        <option value="90">90 дней</option>
        <option value="365">365 дней</option>
      </select></label>
    </div><div class="traffic-content"><p class="traffic-loading">Загружаем статистику…</p></div>`;
    fresh.querySelector('#traffic-period').addEventListener('change', (event) => {
      state.days = Number(event.target.value);
      loadAll();
    });
  }

  async function loadAll() {
    const seq = ++state.seq;
    const content = fresh.querySelector('.traffic-content');
    if (!content) return;
    content.innerHTML = '<p class="traffic-loading">Загружаем статистику…</p>';

    const request = (path) => fetch(`/api/admin/site-traffic/${path}?days=${state.days}`, {
      credentials: 'include',
      cache: 'no-store',
    }).then(async (response) => {
      if (!response.ok) throw new Error('Не удалось загрузить статистику');
      return response.json();
    });

    const [own, yandex, google] = await Promise.allSettled([
      request('overview'),
      request('yandex'),
      request('google'),
    ]);

    if (seq !== state.seq) return;

    const ownData = own.status === 'fulfilled' ? own.value : { available: false, error: own.reason?.message };
    const yandexData = yandex.status === 'fulfilled' ? yandex.value : { available: false, error: yandex.reason?.message };
    const googleData = google.status === 'fulfilled' ? google.value : { available: false, error: google.reason?.message };

    content.innerHTML = [
      block('own', '1', 'Наш учёт', 'Собирается на всех страницах сайта', renderOwn(ownData)),
      block('yandex', '2', 'Яндекс Метрика', 'Данные из счётчика 114750567', renderExternal(yandexData, 'yandex')),
      block('google', '3', 'Google Analytics', 'Данные из ресурса 565294433', renderExternal(googleData, 'google')),
      `<p class="traffic-updated">Обновлено: ${esc(new Date().toLocaleString('ru-RU'))}</p>`,
    ].join('');
  }

  shell();
  document.querySelector('[data-page="traffic"]')?.addEventListener('click', loadAll);
  if (location.hash === '#traffic') loadAll();
}
