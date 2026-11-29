/* GREENTIME — test.greentime.luxe UI script */
(function () {
    'use strict';

    var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.documentElement.classList.add('js-ready');

    var header = document.getElementById('site-header');
    if (header) {
        var toggleHeader = function () {
            header.classList.toggle('is-scrolled', window.scrollY > 8);
        };
        toggleHeader();
        window.addEventListener('scroll', toggleHeader, { passive: true });
    }

    function scrollToTop() {
        window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
    }

    // Mutually exclusive header dropdowns (.nav-dd, .lang-menu)
    var dropdowns = Array.prototype.slice.call(document.querySelectorAll('.nav-dd, .lang-menu'));
    dropdowns.forEach(function (dd) {
        dd.addEventListener('toggle', function () {
            if (!dd.open) return;
            dropdowns.forEach(function (other) {
                if (other !== dd && other.open) other.removeAttribute('open');
            });
        });
    });

    document.addEventListener('click', function (event) {
        dropdowns.forEach(function (dd) {
            if (dd.open && !dd.contains(event.target)) dd.removeAttribute('open');
        });
    });

    document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') return;
        dropdowns.forEach(function (dd) {
            if (dd.open) dd.removeAttribute('open');
        });
    });

    // Scroll-to-top button
    var topLink = document.getElementById('to-top');
    if (topLink) {
        var toggleTop = function () {
            topLink.classList.toggle('is-visible', window.scrollY > 400);
        };
        toggleTop();
        window.addEventListener('scroll', toggleTop, { passive: true });
        topLink.addEventListener('click', function (event) {
            event.preventDefault();
            scrollToTop();
        });
    }

    // Package calculator
    function formatNumber(value) {
        return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    }

    function formatMoney(value) {
        return formatNumber(value) + ' ₸';
    }

    function lessonWord(count, ui) {
        if (count === 1) return ui.pkg_lessons_1;
        if (count >= 2 && count <= 4) return ui.pkg_lessons_2;
        return ui.pkg_lesson;
    }

    function initPackage(root) {
        var i18nNode = document.getElementById('pkg-i18n');
        if (!i18nNode) return;
        var ui = JSON.parse(i18nNode.textContent || '{}');
        var modes = Array.prototype.slice.call(root.querySelectorAll('.pkg-mode'));
        var timeInput = root.querySelector('#pkg-time');
        var countInput = root.querySelector('#pkg-count');
        var timeLabel = root.querySelector('#pkg-time-label');
        var countLabel = root.querySelector('#pkg-count-label');
        var timeHint = root.querySelector('#pkg-time-hint');
        var countHint = root.querySelector('#pkg-count-hint');
        var totalNode = root.querySelector('#pkg-total');
        var saveNode = root.querySelector('#pkg-save');
        var waLink = root.querySelector('#pkg-wa');
        if (!modes.length || !timeInput || !countInput || !totalNode || !waLink) return;

        var timeRow = timeInput.previousElementSibling;
        var timeScale = timeInput.nextElementSibling;
        var countScale = countInput.nextElementSibling;
        var countScaleMax = countScale ? countScale.querySelector('span:last-child') : null;

        function modeData(button) {
            return {
                price: parseInt(button.getAttribute('data-price') || '7000', 10),
                label: button.getAttribute('data-label') || '',
                max: parseInt(button.getAttribute('data-max') || '21', 10),
                time: button.getAttribute('data-time') !== '0',
                step: parseInt(button.getAttribute('data-step') || '500', 10)
            };
        }

        var mode = modeData(modes[0]);

        function hide(node, on) {
            if (!node) return;
            if (on) node.classList.add('is-hidden');
            else node.classList.remove('is-hidden');
        }

        function applyMode() {
            hide(timeRow, !mode.time);
            hide(timeInput, !mode.time);
            hide(timeScale, !mode.time);
            hide(timeHint, !mode.time);

            countInput.setAttribute('max', String(mode.max));
            if (parseInt(countInput.value, 10) > mode.max) countInput.value = String(mode.max);
            if (countScaleMax) countScaleMax.textContent = String(mode.max);
            if (countHint) countHint.textContent = mode.time ? '' : (ui.pkg_owner_hint || '');

            var lists = root.querySelectorAll('.pkg-list');
            var notes = root.querySelectorAll('.pkg-note');
            for (var i = 0; i < lists.length; i++) {
                hide(lists[i], lists[i].classList.contains('pkg-list--owner') === mode.time);
            }
            for (var j = 0; j < notes.length; j++) {
                hide(notes[j], notes[j].classList.contains('pkg-note--owner') === mode.time);
            }
        }

        function update() {
            var hour = parseInt(timeInput.value, 10);
            var count = parseInt(countInput.value, 10);
            var offpeak = hour < 12 || hour >= 17;
            var blocks = Math.floor(count / 3);
            var timeBonus = mode.time && offpeak ? 500 : 0;
            var total = mode.price * count - blocks * (mode.step + timeBonus);
            var saved = mode.price * count - total;

            timeLabel.textContent = (hour < 10 ? '0' : '') + hour + ':00';
            countLabel.textContent = String(count);
            if (mode.time) timeHint.textContent = offpeak ? ui.pkg_offpeak : ui.pkg_peak;

            totalNode.textContent = formatMoney(total);
            if (saved > 0) {
                saveNode.textContent = ui.pkg_save + ': ' + formatMoney(saved);
                saveNode.hidden = false;
            } else {
                saveNode.textContent = '';
                saveNode.hidden = true;
            }

            var tpl = (mode.time ? ui.pkg_wa : (ui.pkg_wa_owner || ui.pkg_wa)) || '';
            var message = tpl
                .replace('{service}', mode.label)
                .replace('{count}', count + ' ' + lessonWord(count, ui))
                .replace('{time}', timeLabel.textContent)
                .replace('{total}', formatNumber(total));
            waLink.href = 'https://wa.me/77078810848?text=' + encodeURIComponent(message);
        }

        modes.forEach(function (button) {
            button.addEventListener('click', function () {
                modes.forEach(function (other) { other.classList.remove('is-active'); });
                button.classList.add('is-active');
                mode = modeData(button);
                applyMode();
                update();
            });
        });
        timeInput.addEventListener('input', update);
        countInput.addEventListener('input', update);
        applyMode();
        update();
    }

    document.querySelectorAll('.pkg').forEach(initPackage);

    // Mobile drawer menu built cleanly from .site-nav
    var headerInner = document.querySelector('.header-inner');
    var siteNav = document.querySelector('.site-nav');
    var actionsBox = document.querySelector('.header-actions');
    if (!headerInner || !siteNav) return;

    var lang = (document.documentElement.lang || 'ru').slice(0, 2);
    var CTA = { ru: 'Записаться на занятие', kk: 'Сабаққа жазылу', en: 'Book a lesson' };
    var MENU = { ru: 'Меню', kk: 'Мәзір', en: 'Menu' };
    var LEARN = { ru: 'Обучение', kk: 'Оқу бағыттары', en: 'Training' };
    var MORE = { ru: 'Разделы', kk: 'Бөлімдер', en: 'Pages' };

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gt-burger';
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'gt-navpanel');
    btn.setAttribute('aria-label', MENU[lang] || MENU.ru);
    btn.innerHTML = '<span class="gt-burger__box" aria-hidden="true"><span></span><span></span><span></span></span>';

    var panel = document.createElement('div');
    panel.className = 'gt-navpanel';
    panel.id = 'gt-navpanel';
    panel.hidden = true;

    var navBox = document.createElement('nav');
    navBox.className = 'gt-navpanel__nav';
    navBox.setAttribute('aria-label', MENU[lang] || MENU.ru);

    var ddLinks = Array.prototype.slice.call(siteNav.querySelectorAll('.nav-dd__item'));
    var topLinks = Array.prototype.slice.call(siteNav.querySelectorAll('.nav__pill'));

    function appendGroup(title, links) {
        if (!links.length) return;
        var grp = document.createElement('div');
        grp.className = 'gt-navpanel__group';
        var lbl = document.createElement('div');
        lbl.className = 'gt-navpanel__label';
        lbl.textContent = title;
        grp.appendChild(lbl);
        links.forEach(function (link) {
            var item = document.createElement('a');
            item.className = 'gt-navpanel__link' + (link.classList.contains('is-active') ? ' is-active' : '');
            item.href = link.getAttribute('href');
            var strong = link.querySelector('strong');
            item.textContent = strong ? strong.textContent : link.textContent.trim();
            if (link.classList.contains('is-active')) item.setAttribute('aria-current', 'page');
            grp.appendChild(item);
        });
        navBox.appendChild(grp);
    }

    appendGroup(LEARN[lang] || LEARN.ru, ddLinks);
    appendGroup(MORE[lang] || MORE.ru, topLinks);

    var cta = document.createElement('a');
    cta.className = 'btn btn--primary gt-navpanel__cta';
    cta.href = 'https://t.me/green_time_drive_bot';
    cta.target = '_blank';
    cta.rel = 'noopener noreferrer';
    cta.textContent = CTA[lang] || CTA.ru;

    var socials = document.createElement('div');
    socials.className = 'gt-navpanel__socials';
    Array.prototype.slice.call(document.querySelectorAll('.dock a')).forEach(function (link) {
        socials.appendChild(link.cloneNode(true));
    });

    panel.appendChild(navBox);
    panel.appendChild(cta);
    if (socials.children.length) panel.appendChild(socials);

    if (actionsBox) {
        actionsBox.appendChild(btn);
    } else {
        headerInner.appendChild(btn);
    }
    headerInner.appendChild(panel);

    function setOpen(open) {
        panel.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        document.body.classList.toggle('gt-nav-open', open);
        if (open) {
            var first = panel.querySelector('a');
            if (first) first.focus();
        }
    }

    btn.addEventListener('click', function () {
        setOpen(panel.hidden);
    });
    panel.addEventListener('click', function (event) {
        if (event.target.closest('a')) setOpen(false);
    });
    document.addEventListener('click', function (event) {
        if (panel.hidden) return;
        if (event.target.closest('.gt-navpanel') || event.target.closest('.gt-burger')) return;
        setOpen(false);
    });
    document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || panel.hidden) return;
        setOpen(false);
        btn.focus();
    });
    window.addEventListener('resize', function () {
        if (window.innerWidth > 1040 && !panel.hidden) setOpen(false);
    });
})();
