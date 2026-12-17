// Avisos bonitos no lugar das janelas do navegador: toast(), confirmar(), perguntar()
(function () {
  window.toast = (msg, tipo = 'ok') => {
    let box = document.getElementById('toasts');
    if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
    const t = document.createElement('div'); t.className = 'toast ' + tipo; t.setAttribute('role', 'status');
    t.textContent = (tipo === 'erro' ? '⚠️ ' : '✅ ') + msg; box.appendChild(t);
    setTimeout(() => t.classList.add('sai'), 3200); setTimeout(() => t.remove(), 3700);
  };
  function modal(msg, corpo, montar) {
    return new Promise(res => {
      const o = document.createElement('div'); o.className = 'modal';
      o.innerHTML = `<div class="caixa" role="dialog" aria-modal="true"><p></p>${corpo}<div class="acoes"><button class="nao">Cancelar</button><button class="add sim"></button></div></div>`;
      o.querySelector('p').textContent = msg; document.body.appendChild(o);
      const fim = v => { o.remove(); res(v); };
      o.addEventListener('click', e => { if (e.target === o) fim(null); });
      o.querySelector('.nao').onclick = () => fim(null);
      montar(o, fim);
    });
  }
  window.confirmar = (msg, ok = 'Confirmar') => modal(msg, '', (o, fim) => {
    const s = o.querySelector('.sim'); s.textContent = ok; s.onclick = () => fim(true); s.focus();
  }).then(v => v === true);
  window.perguntar = (msg, ph = '', ok = 'Enviar') => modal(msg, '<input type="text" maxlength="200">', (o, fim) => {
    const s = o.querySelector('.sim'), i = o.querySelector('input'); s.textContent = ok; i.placeholder = ph; i.focus();
    s.onclick = () => fim(i.value); i.onkeydown = e => { if (e.key === 'Enter') fim(i.value); if (e.key === 'Escape') fim(null); };
  });
})();
