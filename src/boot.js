// Filet de sécurité du démarrage. Script classique (pas un module), chargé avant app.js :
// si un module ne se charge pas (erreur de syntaxe, fichier manquant) ou si l'initialisation plante,
// app.js ne pose jamais window.__remuxBooted. Au lieu d'un écran figé sur « Détection… »,
// on affiche alors l'erreur et un bouton pour relancer.
(function () {
  'use strict';

  var BOOT_TIMEOUT_MS = 3000;
  var errors = [];

  function remember(msg) {
    if (msg && errors.length < 5 && errors.indexOf(msg) < 0) errors.push(String(msg));
  }

  // Phase de capture : attrape aussi l'échec de chargement d'un script (404).
  window.addEventListener('error', function (e) {
    if (window.__remuxBooted) return;
    var t = e && e.target;
    if (t && t !== window && t.tagName === 'SCRIPT') {
      remember('Chargement impossible : ' + (t.getAttribute('src') || 'script'));
    } else if (e) {
      var where = e.filename ? ' (' + e.filename.split('/').pop() + (e.lineno ? ':' + e.lineno : '') + ')' : '';
      remember((e.message || 'Erreur inconnue') + where);
    }
  }, true);

  window.addEventListener('unhandledrejection', function (e) {
    if (window.__remuxBooted) return;
    var r = e && e.reason;
    remember(r && r.message ? r.message : String(r));
  });

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function show() {
    if (window.__remuxBooted || document.querySelector('.boot-error')) return;
    var box = el('div', 'boot-error-box');
    box.setAttribute('role', 'alert');
    box.appendChild(el('b', null, 'Remux n’a pas pu démarrer'));
    box.appendChild(el('span', null,
      'L’interface ne s’est pas chargée correctement. Clique sur « Relancer » ; '
      + 'si le problème revient, ferme Remux puis rouvre-le, ou réinstalle la dernière version.'));
    if (errors.length) box.appendChild(el('code', null, errors.join('\n')));
    var btn = el('button', 'btn btn-primary btn-sm', 'Relancer');
    btn.type = 'button';
    btn.addEventListener('click', function () { location.reload(); });
    box.appendChild(btn);
    var overlay = el('div', 'boot-error');
    overlay.appendChild(box);
    (document.body || document.documentElement).appendChild(overlay);
    btn.focus();

    // Démarrage seulement lent (machine chargée) : on retire le message dès que l'interface est prête.
    var tries = 0;
    var poll = setInterval(function () {
      tries += 1;
      if (window.__remuxBooted) { overlay.parentNode && overlay.parentNode.removeChild(overlay); }
      if (window.__remuxBooted || tries > 40) clearInterval(poll);
    }, 500);
  }

  setTimeout(show, BOOT_TIMEOUT_MS);
}());
