/* GREENTIME — вход в личный кабинет (адаптация скрипта основного сайта). */
(function () {
    'use strict';

    var modal = document.getElementById('profile-modal');
    if (!modal) return;

    var form = document.getElementById('profile-login-form');
    var input = document.getElementById('profile-code');
    var error = document.getElementById('profile-error');
    var lang = (document.documentElement.lang || 'ru').slice(0, 2);
    var FAIL = { ru: 'Не удалось войти', kk: 'Кіру мүмкін болмады', en: 'Could not sign in' };
    var failText = FAIL[lang] || FAIL.ru;
    var last = null;

    function open(event) {
        if (event) event.preventDefault();
        last = document.activeElement;
        modal.hidden = false;
        document.body.style.overflow = 'hidden';
        error.textContent = '';
        input.focus();
    }

    function close() {
        modal.hidden = true;
        document.body.style.overflow = '';
        if (last) last.focus();
    }

    // Делегирование: ссылка на кабинет есть и в шапке, и в мобильном меню
    // (меню пересобирает ссылки и теряет классы, поэтому ловим и по href).
    document.addEventListener('click', function (event) {
        var trigger = event.target.closest('.profile-login-trigger, a[href="#profile-login"]');
        if (trigger) open(event);
    });
    modal.querySelectorAll('[data-profile-close]').forEach(function (el) {
        el.addEventListener('click', close);
    });
    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && !modal.hidden) close();
    });

    form.addEventListener('submit', function (event) {
        event.preventDefault();
        error.textContent = '';
        var button = form.querySelector('button');
        button.disabled = true;
        fetch('/api/profile/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: input.value })
        })
            .then(function (response) {
                return response.json().then(function (data) {
                    return { ok: response.ok, data: data || {} };
                });
            })
            .then(function (result) {
                if (!result.ok) throw new Error(result.data.detail || failText);
                // Кабинет живёт на основном сайте.
                var CABINET = { ru: '/profile.html', en: '/en/profile.html', kk: '/kk/profile.html' };
                window.location.href = 'https://greentime.luxe' + (CABINET[lang] || CABINET.ru);
            })
            .catch(function (err) {
                error.textContent = err.message || failText;
                button.disabled = false;
            });
    });

    if (new URLSearchParams(window.location.search).get('cabinet') === '1') open();
    if (window.location.hash === '#profile-login') open();
})();
