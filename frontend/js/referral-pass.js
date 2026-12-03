/* Реферальная ссылка: передаём код с сайта в бота и в WhatsApp.
   Работает только если человек пришёл по ссылке с ?ref=КОД.
   Без кода в адресе страницы ссылки не меняются вообще. */
(() => {
  'use strict';

  function readCode() {
    const fromUrl = (new URLSearchParams(location.search).get('ref') || '').trim().toUpperCase();
    if (fromUrl) {
      try { sessionStorage.setItem('gt_ref', fromUrl); } catch (e) {}
      return fromUrl;
    }
    try { return (sessionStorage.getItem('gt_ref') || '').trim().toUpperCase(); } catch (e) { return ''; }
  }

  const code = readCode();
  if (!code || !/^[A-Z0-9-]{4,24}$/.test(code)) return;

  const waText = 'Здравствуйте! Хочу записаться на занятие. Пришёл по реферальной ссылке друга. Код пригласившего: ' + code;

  function apply() {
    document.querySelectorAll('a[href*="t.me/green_time_drive_bot"]').forEach((a) => {
      const url = new URL(a.getAttribute('href'), location.href);
      if (url.searchParams.get('start')) return;
      url.searchParams.set('start', code);
      a.setAttribute('href', url.toString());
    });

    document.querySelectorAll('a[href*="wa.me/"]').forEach((a) => {
      const url = new URL(a.getAttribute('href') || '', location.href);
      if (url.searchParams.get('text') === waText) return;
      url.searchParams.set('text', waText);
      a.setAttribute('href', url.toString());
    });
  }

  apply();
  new MutationObserver(apply).observe(document.documentElement, { childList: true, subtree: true });
})();
