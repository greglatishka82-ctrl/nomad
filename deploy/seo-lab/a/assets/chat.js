/* GREENTIME — чат-помощник (адаптация скрипта основного сайта). */
(function () {
    'use strict';

    var win = document.getElementById('chat-window');
    var toggle = document.getElementById('chat-toggle');
    var close = document.getElementById('chat-close');
    var backdrop = document.getElementById('chat-backdrop');
    var form = document.getElementById('chat-form');
    var input = document.getElementById('chat-input');
    var messages = document.getElementById('chat-messages');
    if (!win || !toggle || !messages) return;

    var lang = (document.documentElement.lang || 'ru').slice(0, 2);
    var TEXT = {
        ru: {
            greet: 'Здравствуйте! Это GREENTIME. Спросите про цену, расписание, площадку или запись.',
            fail: 'Не удалось получить ответ. Позвоните: +7 707 881 08 48',
            error: 'Ошибка связи. Позвоните: +7 707 881 08 48',
            prefix: ''
        },
        kk: {
            greet: 'Сәлеметсіз бе! Бұл GREENTIME. Баға, кесте, алаң немесе жазылу туралы сұраңыз.',
            fail: 'Жауап алынбады. Қоңырау шалыңыз: +7 707 881 08 48',
            error: 'Байланыс қатесі. Қоңырау шалыңыз: +7 707 881 08 48',
            prefix: 'Жауапты қазақ тілінде беріңіз. '
        },
        en: {
            greet: 'Hello! This is GREENTIME. Ask about the price, schedule, practice area or booking.',
            fail: 'Could not get an answer. Call: +7 707 881 08 48',
            error: 'Connection error. Call: +7 707 881 08 48',
            prefix: 'Please reply in English. '
        }
    };
    var t = TEXT[lang] || TEXT.ru;
    var history = [];
    var started = false;

    function addMessage(role, text) {
        var node = document.createElement('div');
        node.className = 'msg msg--' + role;
        node.textContent = text;
        messages.appendChild(node);
        messages.scrollTop = messages.scrollHeight;
        return node;
    }

    function open() {
        win.hidden = false;
        if (backdrop) backdrop.hidden = false;
        toggle.hidden = true;
        toggle.setAttribute('aria-expanded', 'true');
        if (window.matchMedia('(max-width: 760px)').matches) {
            document.body.classList.add('chat-open');
        }
        if (!started) {
            started = true;
            addMessage('bot', t.greet);
        }
        if (input) input.focus();
    }

    function hide() {
        win.hidden = true;
        if (backdrop) backdrop.hidden = true;
        toggle.hidden = false;
        toggle.setAttribute('aria-expanded', 'false');
        document.body.classList.remove('chat-open');
    }

    toggle.addEventListener('click', open);
    if (close) close.addEventListener('click', hide);
    if (backdrop) backdrop.addEventListener('click', hide);
    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && !win.hidden) hide();
    });

    if (!form || !input) return;

    form.addEventListener('submit', function (event) {
        event.preventDefault();
        var text = input.value.trim();
        if (!text) return;

        input.value = '';
        addMessage('user', text);
        history.push({ role: 'user', content: text });

        var pending = addMessage('bot', '…');

        fetch('/api/chat/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: t.prefix + text,
                history: history.slice(-10)
            })
        })
            .then(function (response) { return response.json(); })
            .then(function (data) {
                if (pending) pending.remove();
                var reply = (data && data.reply) ? data.reply : t.fail;
                addMessage('bot', reply);
                history.push({ role: 'assistant', content: reply });
            })
            .catch(function () {
                if (pending) pending.remove();
                addMessage('bot', t.error);
            });
    });
})();
