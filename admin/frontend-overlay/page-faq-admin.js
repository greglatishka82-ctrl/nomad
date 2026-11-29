(function () {
  'use strict';
  var loaded = false;

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function api(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json().catch(function () { return {}; });
    });
  }

  function status(text, isError) {
    var el = document.getElementById('page-faq-status');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? '#c0392b' : '#1f7a45';
    if (text) setTimeout(function () { if (el.textContent === text) el.textContent = ''; }, 4000);
  }

  function render(pages) {
    var box = document.getElementById('page-faq-list');
    if (!box) return;
    if (!pages || !pages.length) {
      box.innerHTML = '<p style="color:var(--text-secondary);padding:16px;">Пока нет данных</p>';
      return;
    }
    var langs = { ru: 'RU', kk: 'KK', en: 'EN' };
    box.innerHTML = pages.map(function (page) {
      return '' +
        '<div class="card" style="margin-bottom:18px;">' +
        '<div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">' +
        '<div style="min-width:0;">' +
        '<strong style="font-size:15px;">' + esc(page.page_title) + '</strong>' +
        '<div style="color:var(--text-muted);font-size:13px;">' + esc(page.page_url) + ' · ' + (langs[page.lang] || page.lang) + '</div>' +
        '</div>' +
        '<span style="color:var(--text-muted);font-size:13px;">' + page.items.length + ' вопр.</span>' +
        '</div>' +
        page.items.map(function (it) {
          return '' +
            '<div class="faq-admin-item" style="flex-direction:column;align-items:stretch;gap:8px;">' +
            '<input class="form-control" id="pfq-' + it.id + '" value="' + esc(it.question) + '" placeholder="Вопрос">' +
            '<textarea class="form-control" id="pfa-' + it.id + '" rows="3" placeholder="Ответ">' + esc(it.answer) + '</textarea>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
            '<button class="btn btn-outline btn-sm" data-faq-save="' + it.id + '">💾 Сохранить</button>' +
            '<button class="btn btn-danger btn-sm" data-faq-del="' + it.id + '">🗑️ Удалить</button>' +
            '</div></div>';
        }).join('') +
        '<button class="btn btn-primary btn-sm" style="margin-top:10px;" data-faq-add="' + esc(page.page_url) + '|' + esc(page.page_title) + '|' + esc(page.lang) + '">+ Добавить вопрос на эту страницу</button>' +
        '</div>';
    }).join('');
    loaded = true;
  }

  function load(force) {
    var box = document.getElementById('page-faq-list');
    if (!box) return;
    if (loaded && !force) return;
    api('GET', '/api/admin/page-faq')
      .then(render)
      .catch(function (e) {
        box.innerHTML = '<p style="color:#c0392b;padding:16px;">Не удалось загрузить: ' + esc(e.message) + '</p>';
      });
  }

  function save(id) {
    var q = document.getElementById('pfq-' + id).value.trim();
    var a = document.getElementById('pfa-' + id).value.trim();
    if (!q || !a) { status('Заполните вопрос и ответ', true); return; }
    api('PUT', '/api/admin/page-faq/' + id, { question: q, answer: a })
      .then(function () { status('Сохранено'); load(true); })
      .catch(function (e) { status('Ошибка: ' + e.message, true); });
  }

  function del(id) {
    if (!confirm('Удалить этот вопрос?')) return;
    api('DELETE', '/api/admin/page-faq/' + id)
      .then(function () { status('Удалено'); load(true); })
      .catch(function (e) { status('Ошибка: ' + e.message, true); });
  }

  function add(meta) {
    var parts = meta.split('|');
    var q = prompt('Новый вопрос:');
    if (!q) return;
    var a = prompt('Ответ:');
    if (!a) return;
    api('POST', '/api/admin/page-faq', {
      page_url: parts[0], page_title: parts[1], lang: parts[2], question: q, answer: a,
    }).then(function () { status('Вопрос добавлен'); load(true); })
      .catch(function (e) { status('Ошибка: ' + e.message, true); });
  }

  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;

    var saveBtn = t.closest('[data-faq-save]');
    if (saveBtn) { save(saveBtn.getAttribute('data-faq-save')); return; }

    var delBtn = t.closest('[data-faq-del]');
    if (delBtn) { del(delBtn.getAttribute('data-faq-del')); return; }

    var addBtn = t.closest('[data-faq-add]');
    if (addBtn) { add(addBtn.getAttribute('data-faq-add')); return; }

    var nav = t.closest('[data-page="faq"]');
    if (nav) setTimeout(function () { load(false); }, 500);
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(function () { load(false); }, 1500); });
  } else {
    setTimeout(function () { load(false); }, 1500);
  }
})();
