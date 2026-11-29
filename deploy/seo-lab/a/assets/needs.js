(()=>{
  const LANG = (document.documentElement.lang || 'ru').slice(0,2);
  const T = {
    ru: {sending:'Отправляем…', done:'Спасибо, что поделились! Мы внимательно изучаем ваши потребности и идеи, чтобы создавать новые услуги и решения. Возможно, именно ваш запрос станет основой нашего следующего предложения.', short:'Напишите хотя бы несколько слов — от 10 символов.', fail:'Не удалось отправить. Попробуйте позже.'},
    kk: {sending:'Жіберіп жатырмыз…', done:'Бөліскеніңізге рахмет! Біз қажеттіліктеріңіз мен идеяларыңызды мұқият зерттеп, жаңа қызметтер мен шешімдер жасаймыз. Мүмкін, дәл сіздің сұранысыңыз келесі ұсынысымыздың негізі болады.', short:'Кемінде бірнеше сөз жазыңыз — 10 таңбадан.', fail:'Жіберу мүмкін болмады. Кейінірек қайталап көріңіз.'},
    en: {sending:'Sending…', done:'Thank you for sharing! We carefully study your needs and ideas to create new services and solutions. Your request may become the basis of our next offer.', short:'Please write at least a few words — 10 characters minimum.', fail:'Could not send. Please try again later.'}
  };
  const t = T[LANG] || T.ru;
  const dialog = document.getElementById('needs-dialog');
  const form = document.getElementById('needs-form');
  const intro = document.getElementById('needs-intro');
  const status = document.getElementById('needs-status');
  const field = document.getElementById('needs-text');
  const button = form.querySelector('[type=submit]');
  let opened = 0, opener;

  document.getElementById('needs-open').addEventListener('click', e => {
    opener = e.currentTarget; opened = Date.now(); dialog.showModal(); field.focus();
  });
  document.getElementById('needs-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    opener?.focus();
    if (form.hidden) { form.reset(); form.hidden = false; intro.hidden = false; status.textContent = ''; }
  });
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });

  form.addEventListener('submit', e => {
    e.preventDefault();
    const text = field.value.trim();
    if (text.length < 10) { status.textContent = t.short; field.focus(); return; }
    button.disabled = true;
    status.textContent = t.sending;
    try {
      // Тестовый сайт: ответ никуда не отправляется, сохраняем локально в браузере
      const key = 'greentime-needs';
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      list.push({text, page: location.pathname, lang: LANG, at: new Date().toISOString()});
      localStorage.setItem(key, JSON.stringify(list));
      form.hidden = true;
      intro.hidden = true;
      status.textContent = t.done;
    } catch (err) {
      status.textContent = t.fail;
    } finally {
      button.disabled = false;
    }
  });
})();
