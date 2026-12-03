(function () {
  function ready() {
    var openBtn = document.getElementById('gt-push-open');
    var modal = document.getElementById('gt-push-modal');
    if (!openBtn || !modal) return;
    var closeBtn = document.getElementById('gt-push-close');
    var cancelBtn = document.getElementById('gt-push-cancel');
    var sendBtn = document.getElementById('gt-push-send');
    var titleInput = document.getElementById('gt-push-title');
    var textInput = document.getElementById('gt-push-text');
    var status = document.getElementById('gt-push-status');

    function show() {
      modal.style.display = 'flex';
      status.textContent = '';
      textInput.focus();
    }
    function hide() {
      modal.style.display = 'none';
    }

    openBtn.onclick = show;
    closeBtn.onclick = hide;
    cancelBtn.onclick = hide;
    modal.onclick = function (event) {
      if (event.target === modal) hide();
    };

    sendBtn.onclick = function () {
      var value = textInput.value.trim();
      if (!value) {
        status.textContent = 'Введите текст.';
        return;
      }
      sendBtn.disabled = true;
      status.textContent = 'Отправка…';
      fetch('/api/admin/support/broadcast/push', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          title: (titleInput.value || '').trim() || 'GREENTIME',
          text: value
        })
      }).then(function (resp) {
        return resp.json().catch(function () { return {}; }).then(function (data) {
          if (!resp.ok) throw new Error(data.detail || ('HTTP ' + resp.status));
          status.textContent = 'Отправлено устройств: ' + (data.sent == null ? 0 : data.sent);
          textInput.value = '';
        });
      }).catch(function (error) {
        status.textContent = 'Ошибка: ' + error.message;
      }).finally(function () {
        sendBtn.disabled = false;
      });
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready);
  } else {
    ready();
  }
})();
