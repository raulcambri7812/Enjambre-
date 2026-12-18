(function () {
  'use strict';

  var CFG = window.MALLA_CONFIG || {};
  var CANAL = CFG.CANAL || 'general';
  var MAX_HISTORIAL = 200;
  var TTL_INICIAL = 7;

  function $(id) { return document.getElementById(id); }

  var almacen = {
    get: function (k, def) {
      try { var v = localStorage.getItem(k); return v === null ? def : JSON.parse(v); } catch (e) { return def; }
    },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ } }
  };

  // ---------------------------------------------------------------- estado
  var Cap = window.Capacitor;
  var nativo = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var Mesh = nativo ? Cap.registerPlugin('Mesh') : null;

  var modo = almacen.get('modo', 'ambos');          // 'internet' | 'bluetooth' | 'ambos'
  var nick = almacen.get('nick', '');
  var historial = almacen.get('historial', []);
  var vistos = new Set();

  var quiereBT = false, quiereNet = false;
  var btActivo = false, vecinos = 0;
  var sb = null, canalRT = null, netConectado = false, primeraCarga = true;
  var enLinea = navigator.onLine !== false;
  var salida = [];                                  // mensajes por subir a Internet
  var subiendo = false;
  var avisos = { bt: '', net: '' };

  if (!nick) {
    nick = 'Anon' + Math.floor(100 + Math.random() * 900);
    almacen.set('nick', nick);
  }

  function idAleatorio() {
    var b = new Uint8Array(8);
    (window.crypto || window.msCrypto).getRandomValues(b);
    var s = '';
    for (var i = 0; i < b.length; i++) s += ('0' + b[i].toString(16)).slice(-2);
    return s;
  }

  // ------------------------------------------------------------ pantalla
  function hora(ts) {
    try { return new Date(ts).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }

  function icono(tipo) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    function trazo(d) { var p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.appendChild(p); }
    if (tipo === 'bt') {
      trazo('M6.5 7.5L17 17l-5 5V2l5 5L6.5 16.5');
    } else {
      trazo('M9 2h6v5H9zM2 17h6v5H2zM16 17h6v5h-6zM12 7v5M5 17v-5h14v5');
    }
    return svg;
  }

  function pintarMensaje(m) {
    var lista = $('lista');
    var d = document.createElement('div');
    d.className = 'msg via-' + m.via + (m.via === 'yo' ? ' yo' : '');
    var cab = document.createElement('div');
    cab.className = 'cab';
    var q = document.createElement('span');
    q.className = 'quien';
    q.textContent = m.via === 'yo' ? 'Tú' : m.nick;
    var h = document.createElement('span');
    h.className = 'hora';
    h.textContent = hora(m.ts);
    cab.appendChild(q);
    cab.appendChild(h);
    d.appendChild(cab);
    var t = document.createElement('div');
    t.className = 'cuerpo';
    t.textContent = m.text;
    d.appendChild(t);
    var via = '';
    if (m.via === 'bt') via = 'Vía Bluetooth · ' + (m.saltos > 1 ? m.saltos + ' saltos' : 'directo');
    else if (m.via === 'net') via = 'Vía Internet';
    if (via) {
      var o = document.createElement('div');
      o.className = 'origen';
      o.appendChild(icono(m.via));
      var ot = document.createElement('span');
      ot.textContent = via;
      o.appendChild(ot);
      d.appendChild(o);
    }
    lista.appendChild(d);
    lista.scrollTop = lista.scrollHeight;
  }

  function sistema(texto) {
    var d = document.createElement('div');
    d.className = 'sistema';
    d.textContent = texto;
    $('lista').appendChild(d);
    $('lista').scrollTop = $('lista').scrollHeight;
  }

  function mostrar(m) {
    pintarMensaje(m);
    historial.push(m);
    if (historial.length > MAX_HISTORIAL) historial = historial.slice(-MAX_HISTORIAL);
    almacen.set('historial', historial);
  }

  function chip(id, texto, clase) {
    var e = $(id);
    e.textContent = texto;
    e.className = 'chip' + (clase ? ' ' + clase : '');
  }

  function pintarEstado() {
    // Bluetooth
    if (!quiereBT) chip('est-bt', 'Enlace BT: apagado', '');
    else if (!btActivo) chip('est-bt', 'Enlace BT: sin iniciar', 'mal');
    else if (vecinos > 0) chip('est-bt', 'Enlace BT: ' + vecinos + (vecinos === 1 ? ' nodo' : ' nodos'), 'ok');
    else chip('est-bt', 'Enlace BT: buscando', 'mal');

    // Internet
    var hayConfig = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
    if (!quiereNet) chip('est-net', 'Enlace red: apagado', '');
    else if (!hayConfig) chip('est-net', 'Enlace red: sin configurar', 'mal');
    else if (!enLinea) chip('est-net', 'Enlace red: sin señal', 'mal');
    else if (netConectado) chip('est-net', 'Enlace red: activo', 'ok');
    else chip('est-net', 'Enlace red: conectando', 'mal');

    var botones = document.querySelectorAll('.modos button');
    for (var i = 0; i < botones.length; i++) {
      botones[i].classList.toggle('activo', botones[i].getAttribute('data-modo') === modo);
    }
    $('btn-nick').textContent = '@' + nick;

    var textoAviso = [avisos.bt, avisos.net].filter(Boolean).join(' ');
    $('aviso').hidden = !textoAviso;
    $('aviso').textContent = textoAviso;
  }

  // ------------------------------------------------------------ Internet
  function internetConfigurado() {
    return !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  }

  function iniciarInternet() {
    avisos.net = '';
    if (!internetConfigurado()) {
      avisos.net = 'Internet sin configurar (falta la URL y la clave de Supabase en config.js).';
      pintarEstado();
      return;
    }
    if (!sb) sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
    if (canalRT) return;
    canalRT = sb.channel('malla-' + CANAL)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'mensajes', filter: 'canal=eq.' + CANAL },
        function (payload) { recibirInternet(payload.new, true); })
      .subscribe(function (estado) {
        netConectado = (estado === 'SUBSCRIBED');
        pintarEstado();
        if (netConectado) {
          if (primeraCarga) { primeraCarga = false; cargarRecientes(); }
          vaciarSalida();
        }
      });
  }

  function detenerInternet() {
    if (canalRT && sb) { try { sb.removeChannel(canalRT); } catch (e) { /* nada */ } }
    canalRT = null;
    netConectado = false;
    avisos.net = '';
  }

  function cargarRecientes() {
    sb.from('mensajes').select('msg_id,nick,texto,ts').eq('canal', CANAL)
      .order('id', { ascending: false }).limit(30)
      .then(function (r) {
        if (r.error || !r.data) return;
        r.data.reverse().forEach(function (fila) { recibirInternet(fila, false); });
      });
  }

  function recibirInternet(fila, enVivo) {
    var id = fila.msg_id;
    if (!id || vistos.has(id)) return;
    vistos.add(id);
    var m = { id: id, nick: fila.nick, text: fila.texto, ts: fila.ts, via: 'net' };
    mostrar(m);
    // Puente: lo que llega por Internet también se reparte por la malla Bluetooth.
    if (enVivo && modo === 'ambos' && btActivo && Mesh) {
      Mesh.send({ msgId: id, nick: m.nick, text: m.text, ts: m.ts, ttl: TTL_INICIAL }).catch(function () { /* sin vecinos */ });
    }
  }

  function subirInternet(m, origen) {
    if (!internetConfigurado()) return;
    salida.push({ msg_id: m.id, canal: CANAL, nick: m.nick, texto: m.text, ts: m.ts, origen: origen, intentos: 0 });
    if (salida.length > 50) salida.shift();
    vaciarSalida();
  }

  function vaciarSalida() {
    if (subiendo || !sb || !enLinea || salida.length === 0) return;
    subiendo = true;
    var item = salida[0];
    var fila = { msg_id: item.msg_id, canal: item.canal, nick: item.nick, texto: item.texto, ts: item.ts, origen: item.origen };
    sb.from('mensajes').upsert(fila, { onConflict: 'msg_id', ignoreDuplicates: true })
      .then(function (r) {
        subiendo = false;
        if (r.error) {
          item.intentos++;
          if (item.intentos >= 5) salida.shift();
          setTimeout(vaciarSalida, 5000);
        } else {
          salida.shift();
          vaciarSalida();
        }
      }, function () {
        subiendo = false;
        setTimeout(vaciarSalida, 5000);
      });
  }

  // ------------------------------------------------------------ Bluetooth
  function configurarEscuchasBT() {
    if (!Mesh) return;
    Mesh.addListener('message', function (e) {
      if (vistos.has(e.msgId)) return;
      vistos.add(e.msgId);
      var m = { id: e.msgId, nick: e.nick, text: e.text, ts: e.ts, via: 'bt', saltos: e.saltos };
      mostrar(m);
      // Puente: lo que llega por la malla se sube a Internet si este teléfono tiene red.
      if (modo === 'ambos') subirInternet(m, 'bluetooth');
    });
    Mesh.addListener('estado', function (e) {
      btActivo = !!e.activo;
      vecinos = e.vecinos || 0;
      if (!btActivo && quiereBT) avisos.bt = 'El Bluetooth se apagó. Actívalo y cambia de modo para reiniciar la malla.';
      pintarEstado();
    });
  }

  function iniciarBT() {
    avisos.bt = '';
    if (!Mesh) {
      avisos.bt = 'El Bluetooth solo funciona en la app instalada en Android.';
      pintarEstado();
      return Promise.resolve();
    }
    return Mesh.start().then(function (e) {
      btActivo = !!e.activo;
      vecinos = e.vecinos || 0;
      if (!e.anunciando) {
        avisos.bt = 'Este teléfono no puede anunciarse por Bluetooth; solo se conectará a otros que sí.';
      }
    }).catch(function (err) {
      btActivo = false;
      avisos.bt = (err && err.message) ? err.message : 'No se pudo iniciar el Bluetooth.';
    }).then(pintarEstado);
  }

  function detenerBT() {
    avisos.bt = '';
    if (!Mesh || !btActivo) { btActivo = false; vecinos = 0; return Promise.resolve(); }
    return Mesh.stop().catch(function () { /* ya parado */ }).then(function () {
      btActivo = false;
      vecinos = 0;
    });
  }

  // ------------------------------------------------------------ modos
  function aplicarModo() {
    quiereNet = (modo !== 'bluetooth');
    quiereBT = (modo !== 'internet');
    if (quiereNet) iniciarInternet(); else detenerInternet();
    var p = quiereBT ? iniciarBT() : detenerBT();
    pintarEstado();
    return p.then(pintarEstado);
  }

  function cambiarModo(nuevo) {
    if (nuevo === modo) return;
    modo = nuevo;
    almacen.set('modo', modo);
    aplicarModo();
  }

  // ------------------------------------------------------------ enviar
  function enviar(texto) {
    texto = (texto || '').trim().slice(0, 200);
    if (!texto) return;
    var m = { id: idAleatorio(), nick: nick, text: texto, ts: Date.now(), via: 'yo' };
    vistos.add(m.id);
    mostrar(m);

    if (quiereBT && btActivo && Mesh) {
      Mesh.send({ msgId: m.id, nick: m.nick, text: m.text, ts: m.ts, ttl: TTL_INICIAL })
        .then(function (r) {
          if (r && r.vecinos === 0 && !quiereNet) sistema('Nadie cerca por Bluetooth todavía: nadie recibió el mensaje.');
        })
        .catch(function (e) { sistema('Bluetooth: ' + ((e && e.message) || 'no se pudo enviar.')); });
    }
    if (quiereNet) {
      if (!internetConfigurado()) sistema('Internet sin configurar: el mensaje no salió por Internet.');
      else subirInternet(m, 'internet');
    }
  }

  // ------------------------------------------------------------ pantalla Commodore
  function sincronizarPantalla() {
    var campo = $('texto');
    var v = campo.value;
    var pos = campo.selectionStart;
    if (pos === null || pos === undefined) pos = v.length;
    $('antes').textContent = v.slice(0, pos);
    $('despues').textContent = v.slice(pos);
    $('c64').classList.toggle('escrito', v.length > 0);
  }

  // ------------------------------------------------------------ arranque
  function iniciar() {
    historial.forEach(function (m) { vistos.add(m.id); pintarMensaje(m); });

    var botones = document.querySelectorAll('.modos button');
    for (var i = 0; i < botones.length; i++) {
      botones[i].addEventListener('click', function (ev) { cambiarModo(ev.currentTarget.getAttribute('data-modo')); });
    }
    $('btn-nick').addEventListener('click', function () {
      var n = window.prompt('Tu apodo (máx. 16 letras):', nick);
      if (n === null) return;
      n = n.trim().slice(0, 16);
      if (!n) return;
      nick = n;
      almacen.set('nick', nick);
      pintarEstado();
    });
    $('form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var campo = $('texto');
      enviar(campo.value);
      campo.value = '';
      sincronizarPantalla();
    });
    var campoTxt = $('texto');
    ['input', 'keyup', 'click', 'select', 'touchend'].forEach(function (ev) {
      campoTxt.addEventListener(ev, function () { setTimeout(sincronizarPantalla, 0); });
    });
    campoTxt.addEventListener('focus', function () { $('c64').classList.add('foco'); sincronizarPantalla(); });
    campoTxt.addEventListener('blur', function () { $('c64').classList.remove('foco'); });
    sincronizarPantalla();

    window.addEventListener('online', function () { enLinea = true; pintarEstado(); vaciarSalida(); });
    window.addEventListener('offline', function () { enLinea = false; pintarEstado(); });

    configurarEscuchasBT();
    pintarEstado();
    aplicarModo();
  }

  document.addEventListener('DOMContentLoaded', iniciar);
})();
