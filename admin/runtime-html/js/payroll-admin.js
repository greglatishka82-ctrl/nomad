/* ==========================================================================
   PAYROLL — зарплата инструкторов.
   Отдельный классический скрипт: не входит в основной bundle админки,
   поэтому его можно выкатить на VPS без пересборки React/Vite-бандла.
   ========================================================================== */
(() => {
  'use strict';

  const API = '/api/admin';
  const PAYROLL_START = '2026-12-01';
  const initialHash = window.location.hash;
  const initialToday = todayAlmaty();

  const state = {
    data: null,
    loading: false,
    // Пока админ не выбрал период вручную, страница сама переходит
    // на новый день после полуночи.
    autoRange: true,
    from: PAYROLL_START,
    // До 1 декабря период не может начинаться раньше старта системы.
    to: initialToday < PAYROLL_START ? PAYROLL_START : initialToday,
  };

  // ---------- helpers ----------

  function todayAlmaty() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Almaty',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch (_) {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    }
  }

  function nowAlmatyIso() {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Almaty',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date());
      const get = (type) => (parts.find((part) => part.type === type) || {}).value || '00';
      return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
    } catch (_) {
      return `${todayAlmaty()}T00:00`;
    }
  }

  function shiftDate(iso, days) {
    const parts = String(iso).split('-').map(Number);
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function fmt(value) {
    return Number(value || 0).toLocaleString('ru-RU');
  }

  function money(value) {
    return `${fmt(value)} ₸`;
  }

  function pct(value) {
    return `${Number(value || 0).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%`;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function dateRu(iso) {
    if (!iso) return '—';
    const raw = String(iso).slice(0, 10);
    const parts = raw.split('-');
    if (parts.length !== 3) return String(iso);
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
  }

  function timeRu(iso) {
    if (!iso) return '';
    const raw = String(iso);
    return raw.length >= 16 ? raw.slice(11, 16) : '';
  }

  function dateTimeRu(iso) {
    const time = timeRu(iso);
    return time ? `${dateRu(iso)}, ${time}` : dateRu(iso);
  }

  function el(id) {
    return document.getElementById(id);
  }

  function setText(id, text) {
    const node = el(id);
    if (node) node.textContent = text;
  }

  function marginAttr(value) {
    return Number(value) < 0 ? ' style="color:var(--danger);font-weight:700"' : '';
  }

  async function api(path, options = {}) {
    const config = {
      credentials: 'include',
      cache: 'no-store',
      ...options,
      headers: { ...(options.headers || {}) },
    };
    if (config.body && !config.headers['Content-Type']) {
      config.headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${API}${path}`, config);
    let payload = null;
    try {
      payload = await response.json();
    } catch (_) {
      payload = null;
    }
    if (response.status === 401) {
      throw new Error('Сессия истекла — войдите в панель заново');
    }
    if (!response.ok) {
      throw new Error((payload && payload.detail) || `Ошибка ${response.status}`);
    }
    return payload;
  }

  function setUpdated(text, isError) {
    const node = el('payroll-updated');
    if (!node) return;
    node.textContent = text;
    node.className = `badge ${isError ? 'badge-danger' : 'badge-info'}`;
    node.title = text;
  }

  // ---------- rendering ----------

  function render(data) {
    state.data = data;
    const totals = data.totals || {};
    const history = data.history || [];

    setText('payroll-kpi-unpaid', money(totals.unpaid_amount));
    let unpaidDetail = `${fmt(totals.unpaid_lessons)} неоплаченных занятий`;
    if (Number(totals.unpaid_covered) > 0) {
      unpaidDetail += ` · сертиф./пакет: ${fmt(totals.unpaid_covered)} на ${money(totals.unpaid_covered_payout)}`;
    }
    setText('payroll-kpi-unpaid-detail', unpaidDetail);

    setText('payroll-kpi-lessons', fmt(totals.lessons));
    setText('payroll-kpi-lessons-detail', `${fmt(totals.clients)} клиентов за период`);

    setText('payroll-kpi-avg', money(totals.avg_rate));
    setText('payroll-kpi-avg-detail', `${money(totals.payout)} начислено`);

    setText('payroll-kpi-paid', money(totals.paid_total));
    if (history.length) {
      const last = history[0];
      setText('payroll-kpi-paid-detail', `${dateTimeRu(last.created_at)} · ${last.instructor_name}`);
    } else {
      setText('payroll-kpi-paid-detail', 'выплат ещё не было');
    }

    setText('payroll-range-label', `${dateRu(data.start)} — ${dateRu(data.end)}`);
    renderStartNote(totals);
    renderInstructors(data.instructors || []);
    renderPeriod(data.instructors || [], totals);
    renderDays(data.days || []);
    renderReturn(data);
    renderHistory(history);
  }

  function renderStartNote(totals) {
    const note = el('payroll-start-note');
    if (!note) return;
    if (nowAlmatyIso() < `${PAYROLL_START}T07:00`) {
      note.classList.remove('hidden');
      note.textContent = 'Новая система стартует 1 декабря 2026 в 07:00 по Павлодару. Занятия до этого момента не учитываются.';
    } else if (!totals.lessons && !totals.unpaid_lessons) {
      note.classList.remove('hidden');
      note.textContent = 'За выбранный период завершённых занятий пока нет. Как только занятие отметят завершённым, сумма появится здесь.';
    } else {
      note.classList.add('hidden');
    }
  }

  function renderInstructors(instructors) {
    const tbody = el('payroll-instructors');
    if (!tbody) return;
    if (!instructors.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="payroll-empty">Нет данных по инструкторам</td></tr>';
      return;
    }
    const sorted = instructors.slice().sort((a, b) => {
      return (b.unpaid_amount || 0) - (a.unpaid_amount || 0)
        || (b.lessons || 0) - (a.lessons || 0)
        || String(a.name).localeCompare(String(b.name), 'ru');
    });
    tbody.innerHTML = sorted.map((item) => {
      const hasDebt = Number(item.unpaid_amount) > 0 && Number(item.unpaid_lessons) > 0;
      const halfLocked = !hasDebt || item.next_stage !== 'first_half';
      const remainderLocked = !hasDebt || item.next_stage !== 'remainder';
      const stageClass = item.next_stage === 'first_half' ? 'half' : 'remainder';
      const stageText = item.next_stage === 'first_half' ? '1/2 ЗП' : 'Остаток ЗП';
      return `<tr>
        <td>
          <strong>${esc(item.name)}</strong><br>
          <button type="button" class="payroll-link" data-details="${item.instructor_id}" data-name="${esc(item.name)}">расшифровка</button>
        </td>
        <td class="num">${fmt(item.unpaid_lessons)}</td>
        <td class="num">${fmt(item.unpaid_first)}</td>
        <td class="num">${fmt(item.unpaid_second)}</td>
        <td class="num">${fmt(item.unpaid_third)}</td>
        <td class="num">${fmt(item.unpaid_fourth_plus)}</td>
        <td class="num">${fmt(item.unpaid_covered)}${Number(item.unpaid_covered_payout) > 0 ? `<br><span style="color:var(--text-muted);font-size:10.5px">${money(item.unpaid_covered_payout)}</span>` : ''}</td>
        <td class="num"><strong>${money(item.unpaid_amount)}</strong></td>
        <td><span class="payroll-stage ${stageClass}">${stageText}</span></td>
        <td class="payroll-no-print">
          <div class="payroll-pay-actions">
            <button type="button" class="btn btn-primary btn-sm payroll-pay-btn${halfLocked ? ' is-locked' : ''}"
              data-id="${item.instructor_id}" data-stage="first_half" data-name="${esc(item.name)}"
              data-amount="${Number(item.unpaid_amount) || 0}" data-lessons="${Number(item.unpaid_lessons) || 0}"
              ${halfLocked ? 'disabled' : ''}>1/2 ЗП</button>
            <button type="button" class="btn btn-outline btn-sm payroll-pay-btn${remainderLocked ? ' is-locked' : ''}"
              data-id="${item.instructor_id}" data-stage="remainder" data-name="${esc(item.name)}"
              data-amount="${Number(item.unpaid_amount) || 0}" data-lessons="${Number(item.unpaid_lessons) || 0}"
              ${remainderLocked ? 'disabled' : ''}>Остаток ЗП</button>
          </div>
        </td>
      </tr>`;
    }).join('');
  }

  function renderPeriod(instructors, totals) {
    const tbody = el('payroll-period-rows');
    const tfoot = el('payroll-period-total');
    if (!tbody || !tfoot) return;

    const rows = instructors
      .filter((item) => Number(item.lessons) > 0)
      .sort((a, b) => (b.lessons || 0) - (a.lessons || 0) || String(a.name).localeCompare(String(b.name), 'ru'));

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="payroll-empty">За выбранный период занятий нет</td></tr>';
      tfoot.innerHTML = '';
      return;
    }

    tbody.innerHTML = rows.map((item) => `<tr>
      <td><strong>${esc(item.name)}</strong></td>
      <td class="num">${fmt(item.lessons)}</td>
      <td class="num">${fmt(item.first)}</td>
      <td class="num">${fmt(item.second)}</td>
      <td class="num">${fmt(item.third)}</td>
      <td class="num">${fmt(item.fourth_plus)}</td>
      <td class="num">${fmt(item.covered_lessons)}${Number(item.covered_payout) > 0 ? `<br><span style="color:var(--text-muted);font-size:10.5px">${money(item.covered_payout)}</span>` : ''}</td>
      <td class="num">${money(item.payout)}</td>
      <td class="num">${money(item.revenue)}</td>
      <td class="num"${marginAttr(item.margin)}>${money(item.margin)}</td>
      <td class="num">${pct(item.repeat_share)}</td>
    </tr>`).join('');

    tfoot.innerHTML = `<tr>
      <td>Итого</td>
      <td class="num">${fmt(totals.lessons)}</td>
      <td class="num">${fmt(totals.first)}</td>
      <td class="num">${fmt(totals.second)}</td>
      <td class="num">${fmt(totals.third)}</td>
      <td class="num">${fmt(totals.fourth_plus)}</td>
      <td class="num">${fmt(totals.covered_lessons)}${Number(totals.covered_payout) > 0 ? `<br><span style="color:var(--text-muted);font-size:10.5px">${money(totals.covered_payout)}</span>` : ''}</td>
      <td class="num">${money(totals.payout)}</td>
      <td class="num">${money(totals.revenue)}</td>
      <td class="num"${marginAttr(totals.margin)}>${money(totals.margin)}</td>
      <td class="num">${pct(totals.repeat_share)}</td>
    </tr>`;
  }

  function renderDays(days) {
    const tbody = el('payroll-days');
    if (!tbody) return;
    if (!days.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="payroll-empty">За выбранный период занятий нет</td></tr>';
      return;
    }
    const today = todayAlmaty();
    tbody.innerHTML = days.slice().reverse().map((day) => {
      const cash = Number(day.revenue || 0) - Number(day.covered_value || 0);
      const covered = Number(day.covered_lessons || 0)
        ? `${fmt(day.covered_lessons)} · ${money(day.covered_value)}`
        : '—';
      return `<tr class="${day.date === today ? 'payroll-today' : ''}">
        <td>${dateRu(day.date)}${day.date === today ? ' <span class="badge badge-success">сегодня</span>' : ''}</td>
        <td class="num">${fmt(day.lessons)}</td>
        <td class="num">${money(cash)}</td>
        <td class="num">${covered}</td>
        <td class="num">${money(day.payout)}</td>
        <td class="num"${marginAttr(day.margin)}>${money(day.margin)}</td>
      </tr>`;
    }).join('');
  }

  function bar(label, value, total) {
    const width = total > 0 ? Math.min(100, Math.max(0, (Number(value) / total) * 100)) : 0;
    return `<div class="payroll-bar-row">
      <span>${esc(label)}</span>
      <span class="payroll-bar-track"><i style="width:${width.toFixed(1)}%"></i></span>
      <span style="text-align:right">${fmt(value)}</span>
    </div>`;
  }

  function renderReturn(data) {
    const box = el('payroll-return');
    if (!box) return;
    const totals = data.totals || {};
    const lessons = Number(totals.lessons || 0);
    const clients = Number(totals.clients || 0);
    const average = clients ? lessons / clients : 0;
    const rows = (data.instructors || [])
      .filter((item) => Number(item.lessons) > 0)
      .sort((a, b) => Number(b.repeat_share || 0) - Number(a.repeat_share || 0))
      .slice(0, 6);

    box.innerHTML = `
      <div class="payroll-return-grid">
        <div class="payroll-return-item"><span>Повторные занятия</span><b>${pct(totals.repeat_share)}</b></div>
        <div class="payroll-return-item"><span>Клиентов вернулось</span><b>${fmt(totals.repeat_clients)}</b></div>
        <div class="payroll-return-item"><span>Сменили инструктора</span><b>${fmt(totals.multi_instructor_clients)}</b></div>
        <div class="payroll-return-item"><span>В среднем занятий</span><b>${average.toLocaleString('ru-RU', { maximumFractionDigits: 1 })}</b></div>
      </div>
      <div class="payroll-bars">
        ${bar('1-й визит', totals.first, lessons)}
        ${bar('2-й визит', totals.second, lessons)}
        ${bar('3-й визит', totals.third, lessons)}
        ${bar('4-й и далее', totals.fourth_plus, lessons)}
      </div>
      <table class="payroll-return-table">
        <tr>
          <td style="color:var(--text-muted);font-weight:700">Инструктор</td>
          <td style="color:var(--text-muted);font-weight:700">Клиентов</td>
          <td style="color:var(--text-muted);font-weight:700">Возвраты</td>
        </tr>
        ${rows.map((item) => `<tr>
          <td>${esc(item.name)}</td>
          <td>${fmt(item.clients)}</td>
          <td>${pct(item.repeat_share)}</td>
        </tr>`).join('') || '<tr><td colspan="3" style="color:var(--text-muted);padding:12px 0">Нет данных</td></tr>'}
      </table>
    `;
  }

  function renderHistory(history) {
    const tbody = el('payroll-history');
    if (!tbody) return;
    if (!history.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="payroll-empty">Выплат пока не было</td></tr>';
      return;
    }
    tbody.innerHTML = history.map((item) => {
      const stageClass = item.stage === 'first_half' ? 'half' : 'remainder';
      const period = item.period_start
        ? `${dateRu(item.period_start)} — ${dateRu(item.period_end)}`
        : '—';
      return `<tr>
        <td>${dateTimeRu(item.created_at)}</td>
        <td><strong>${esc(item.instructor_name)}</strong></td>
        <td><span class="payroll-stage ${stageClass}">${esc(item.stage_label)}</span></td>
        <td class="num">${money(item.amount)}</td>
        <td class="num">${fmt(item.lessons_count)}</td>
        <td>${period}</td>
        <td>${esc(item.created_by)}</td>
      </tr>`;
    }).join('');
  }

  // ---------- modal ----------

  function openModal() {
    const modal = el('payroll-modal');
    if (modal) modal.classList.remove('hidden');
  }

  function closeModal() {
    const modal = el('payroll-modal');
    if (modal) modal.classList.add('hidden');
    const confirm = el('payroll-modal-confirm');
    if (confirm) {
      confirm.style.display = 'block';
      confirm.disabled = false;
    }
    const cancel = el('payroll-modal-cancel');
    if (cancel) cancel.textContent = 'Отмена';
  }

  function openPayModal(button) {
    const id = Number(button.dataset.id);
    const stage = button.dataset.stage;
    const name = button.dataset.name || 'инструктор';
    const amount = Number(button.dataset.amount) || 0;
    const lessons = Number(button.dataset.lessons) || 0;
    const label = stage === 'first_half' ? '1/2 ЗП' : 'Остаток ЗП';

    setText('payroll-modal-title', `Выплата: ${name}`);
    const body = el('payroll-modal-body');
    if (body) {
      body.innerHTML = `
        <p>Зафиксировать выплату <strong>${label}</strong>?</p>
        <div class="payroll-modal-amount">${money(amount)}</div>
        <p>За ${fmt(lessons)} занятий. После подтверждения баланс станет 0, а серии визитов клиентов продолжат считаться.</p>
        <p class="payroll-modal-note">Сумма фиксируется в момент подтверждения: если за это время завершат ещё занятие, она может увеличиться. Запись попадёт в историю выплат, отменить её нельзя.</p>
      `;
    }
    const confirm = el('payroll-modal-confirm');
    if (confirm) {
      confirm.style.display = 'block';
      confirm.disabled = false;
      confirm.textContent = `Выдать ${money(amount)}`;
      confirm.onclick = () => submitPay(id, stage, name, amount);
    }
    openModal();
  }

  async function submitPay(id, stage, name, amount) {
    const confirm = el('payroll-modal-confirm');
    if (!confirm) return;
    confirm.disabled = true;
    confirm.textContent = 'Сохраняем…';
    const oldError = el('payroll-modal-error');
    if (oldError) oldError.remove();
    try {
      const result = await api('/payroll/pay', {
        method: 'POST',
        body: JSON.stringify({ instructor_id: id, stage }),
      });
      closeModal();
      setUpdated(`Выплачено ${money(result.amount)} · ${name}`);
      await loadPayroll(true);
    } catch (error) {
      confirm.disabled = false;
      confirm.textContent = `Выдать ${money(amount)}`;
      const body = el('payroll-modal-body');
      if (body) {
        body.insertAdjacentHTML('beforeend', `<p id="payroll-modal-error" class="payroll-modal-note" style="color:var(--danger)">${esc(error.message)}</p>`);
      }
    }
  }

  async function openDetails(id, name) {
    setText('payroll-modal-title', `Неоплаченные занятия — ${name}`);
    const body = el('payroll-modal-body');
    if (body) body.innerHTML = '<p class="payroll-empty">Загрузка…</p>';
    const confirm = el('payroll-modal-confirm');
    if (confirm) confirm.style.display = 'none';
    const cancel = el('payroll-modal-cancel');
    if (cancel) cancel.textContent = 'Закрыть';
    openModal();
    try {
      const data = await api(`/payroll/instructor/${id}`);
      renderDetails(data);
    } catch (error) {
      if (body) body.innerHTML = `<p class="payroll-empty" style="color:var(--danger)">${esc(error.message)}</p>`;
    }
  }

  function renderDetails(data) {
    const body = el('payroll-modal-body');
    if (!body) return;
    const items = data.items || [];
    if (!items.length) {
      body.innerHTML = '<p class="payroll-empty">Все занятия инструктора оплачены.</p>';
      return;
    }
    body.innerHTML = `
      <p><strong>${money(data.amount)}</strong> за ${fmt(data.lessons)} занятий</p>
      <div class="payroll-detail-scroll">
        <table class="payroll-detail-table">
          <thead>
            <tr>
              <th>Дата</th>
              <th>Время</th>
              <th>Клиент</th>
              <th>Визит</th>
              <th>Ставка</th>
              <th>Цена</th>
            </tr>
          </thead>
          <tbody>
            ${items.map((item) => `<tr>
              <td>${dateRu(item.date)}</td>
              <td>${esc(item.time)}</td>
              <td>${esc(item.client_name)}${item.covered ? ' <span class="badge badge-info">сертификат/пакет</span>' : ''}</td>
              <td>${fmt(item.visit_no)}</td>
              <td class="num">${money(item.rate)}</td>
              <td class="num">${money(item.price)}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <p class="payroll-modal-note">Серия считается по состоявшимся занятиям. Смена инструктора начинает серию заново, отмена или перенос её не прерывают.</p>
    `;
  }

  // ---------- loading ----------

  async function loadPayroll() {
    if (state.loading) return;
    state.loading = true;
    setUpdated('Обновление…');
    try {
      const query = new URLSearchParams({
        date_from: state.from,
        date_to: state.to,
      });
      const data = await api(`/payroll/overview?${query.toString()}`);
      render(data);
      setUpdated(`Обновлено ${timeRu(data.generated_at) || 'сейчас'}`);
    } catch (error) {
      setUpdated(error.message || 'Ошибка загрузки', true);
      if (!state.data) {
        ['payroll-instructors', 'payroll-period-rows', 'payroll-days', 'payroll-history'].forEach((id) => {
          const node = el(id);
          if (node) node.innerHTML = `<tr><td colspan="10" class="payroll-empty" style="color:var(--danger)">${esc(error.message)}</td></tr>`;
        });
      }
    } finally {
      state.loading = false;
    }
  }

  function syncRangeInputs() {
    const from = el('payroll-from');
    const to = el('payroll-to');
    if (from) from.value = state.from;
    if (to) to.value = state.to;
  }

  function applyPayrollRange() {
    const from = el('payroll-from');
    const to = el('payroll-to');
    if (!from || !to || !from.value || !to.value) {
      setUpdated('Укажите обе даты', true);
      return;
    }
    state.autoRange = false;
    state.from = from.value;
    state.to = to.value;
    loadPayroll();
  }

  function setPayrollQuickRange(kind) {
    state.autoRange = false;
    const today = todayAlmaty();
    let from = PAYROLL_START;
    let to = today;
    if (kind === 'today') from = today;
    if (kind === 'week') from = shiftDate(today, -6);
    if (kind === 'month') from = `${today.slice(0, 8)}01`;
    if (to < PAYROLL_START) to = PAYROLL_START;
    if (from < PAYROLL_START) from = PAYROLL_START;
    state.from = from;
    state.to = to;
    syncRangeInputs();
    loadPayroll();
  }

  function activatePayroll() {
    const title = el('page-title');
    if (title) title.textContent = 'Зарплата';
    if (state.autoRange) {
      const today = todayAlmaty();
      state.to = today < PAYROLL_START ? PAYROLL_START : today;
    }
    syncRangeInputs();
    loadPayroll();
  }

  // ---------- events ----------

  function init() {
    syncRangeInputs();

    // Если страница уже открыта (прямой переход или preview), данные
    // нужно загрузить сразу, не дожидаясь клика по меню.
    const currentPage = el('page-payroll');
    if (currentPage && currentPage.classList.contains('active')) {
      loadPayroll();
    }

    document.addEventListener('click', (event) => {
      const payButton = event.target.closest('.payroll-pay-btn');
      if (payButton && !payButton.disabled) {
        event.preventDefault();
        openPayModal(payButton);
        return;
      }
      const detailsButton = event.target.closest('[data-details]');
      if (detailsButton) {
        event.preventDefault();
        openDetails(Number(detailsButton.dataset.details), detailsButton.dataset.name || 'инструктор');
        return;
      }
      if (event.target.closest('.nav-item[data-page="payroll"]')) {
        setTimeout(activatePayroll, 0);
      }
    });

    const modal = el('payroll-modal');
    if (modal) {
      modal.addEventListener('click', (event) => {
        if (event.target === modal) closeModal();
      });
    }
    const close = el('payroll-modal-close');
    if (close) close.onclick = closeModal;
    const cancel = el('payroll-modal-cancel');
    if (cancel) cancel.onclick = closeModal;
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeModal();
    });

    window.addEventListener('hashchange', () => {
      if (window.location.hash === '#payroll') {
        setTimeout(() => {
          const button = document.querySelector('.nav-item[data-page="payroll"]');
          if (button) button.click();
        }, 30);
      }
    });

    // admin.js при загрузке может увести hash на dashboard, поэтому
    // запоминаем исходный адрес до его инициализации. После логина ждём,
    // пока появится рабочий экран, и открываем «Зарплату» ещё раз.
    if (initialHash === '#payroll' || window.location.hash === '#payroll') {
      setTimeout(() => {
        const button = document.querySelector('.nav-item[data-page="payroll"]');
        if (button) button.click();
      }, 120);
      let attempts = 0;
      const waitForDashboard = setInterval(() => {
        const dashboard = el('dashboard-screen');
        if (dashboard && dashboard.classList.contains('active')) {
          clearInterval(waitForDashboard);
          const button = document.querySelector('.nav-item[data-page="payroll"]');
          if (button) button.click();
        } else if (++attempts > 120) {
          clearInterval(waitForDashboard);
        }
      }, 250);
    }

    // Живое обновление раз в минуту, только когда вкладка открыта.
    setInterval(() => {
      const page = el('page-payroll');
      if (!page || !page.classList.contains('active') || document.hidden) return;
      if (state.autoRange) {
        const today = todayAlmaty();
        const nextTo = today < PAYROLL_START ? PAYROLL_START : today;
        if (state.to !== nextTo) {
          state.to = nextTo;
          syncRangeInputs();
        }
      }
      loadPayroll();
    }, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.loadPayroll = loadPayroll;
  window.applyPayrollRange = applyPayrollRange;
  window.setPayrollQuickRange = setPayrollQuickRange;
})();
