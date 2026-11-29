/* GREENTIME — модалка «Как нас найти» (как на основном сайте). */
(function () {
    'use strict';

    var modal = document.getElementById('directions-modal');
    if (!modal) return;

    var video = modal.querySelector('video');
    var last = null;

    function open(event) {
        if (event) event.preventDefault();
        last = document.activeElement;
        modal.hidden = false;
        document.body.style.overflow = 'hidden';
        var closeBtn = modal.querySelector('.directions-modal__close');
        if (closeBtn) closeBtn.focus();
    }

    function close() {
        modal.hidden = true;
        document.body.style.overflow = '';
        if (video && !video.paused) video.pause();
        if (last) last.focus();
    }

    document.addEventListener('click', function (event) {
        if (event.target.closest('[data-open-directions]')) {
            open(event);
            return;
        }
        if (event.target.closest('[data-close-directions]')) close();
    });

    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && !modal.hidden) close();
    });
})();
