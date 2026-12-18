(function () {
  'use strict';

  var CFG = window.MALLA_CONFIG || {};
  var MAX_HISTORIAL = 200;
  var TTL = 7;
  var T = window.Proto.TIPO;
  var Proto = window.Proto;
  var DIEZ_MIN = 10 * 60 * 1000;
  var TRES_MIN = 3 * 60 * 1000;

  function $(id) { return document.getElementById(id); }

  var almacen = {
    get: function (k, def) {
      try { var v = localStorage.getItem(k); return v === null ? def : JSON.parse(v); } catch (e) { return def; }
    },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ } }
  };

  // Si algo falla en el teléfono, se muestra en pantalla (no solo en la consola).
  var erroresJS = [];
  function reportarError(donde, e) {
    var m = donde + ': ' + ((e && (e.message || e.reason && e.reason.message)) || String(e && e.reason || e));
    if (erroresJS.indexOf(m) < 0) erroresJS.push(m);
    var a = document.getElementById('aviso');
    if (a) { a.hidden = false; a.textContent = 'ERROR ' + erroresJS.slice(-3).join(' | '); }
  }
  window.addEventListener('error', function (ev) { reportarError('js', ev.error || ev.message); });
  window.addEventListener('unhandledrejection', function (ev) { if (window.console) console.warn('promesa rechazada', ev && ev.reason); });
  function seguro(donde, fn) { try { return fn(); } catch (e) { reportarError(donde, e); } }

  // ---------------------------------------------------------------- estado
  // El motor de Capacitor (vendor/capacitor.js) agrega registerPlugin al puente nativo.
  var Cap = window.Capacitor;
  if (Cap && typeof Cap.registerPlugin !== 'function' && window.capacitorExports && capacitorExports.registerPlugin) {
    Cap = capacitorExports.Capacitor || Cap;
    if (typeof Cap.registerPlugin !== 'function') Cap.registerPlugin = capacitorExports.registerPlugin;
  }
  var nativo = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var Mesh = nativo ? Cap.registerPlugin('Mesh') : null;
  // Ubicación del propio WebView (el permiso lo pide el plugin Mesh al iniciar).
  var Geo = (navigator.geolocation) ? {
    getCurrentPosition: function (o) {
      return new Promise(function (ok, mal) { navigator.geolocation.getCurrentPosition(ok, mal, o); });
    }
  } : null;

  var modo = almacen.get('modo', 'ambos');            // 'internet' | 'bluetooth' | 'ambos'
  var nick = almacen.get('nick', '');
  var ident = null;                                    // mis llaves
  var codigoGrupo = almacen.get('grupo', '');         // código del grupo privado (sin él no se conecta a nada)
  var grupo = null;                                    // {id, tag, clave} derivado del código
  var contactos = almacen.get('contactos', {});       // id -> {id, nick, pubE, pubS, ts, visto, visto_bt, visto_net, saltos, verificado, lp}
  var noLeidos = almacen.get('noLeidos', {});
  var historiales = almacen.get('historiales', null);
  if (!historiales) {
    historiales = { general: almacen.get('historial', []) };
  }
  var vista = 'general';                               // 'general' | 'mapa' | 'privados' | 'conv'
  var convId = null;
  var vistos = new Set();
  var pendientes = {};                                 // id remitente -> paquetes privados esperando su llave
  var envios = almacen.get('envios', {});             // mis privados sin acuse de entrega: id -> {para, b64, ts, n, ultimo}
  var valija = almacen.get('valija', {});             // privados de otros que llevo conmigo para entregarlos después
  var porLeer = almacen.get('porLeer', {});           // id contacto -> ids recibidos que aún no marco como leídos
  var cacheAdj = {};                                  // ruta del adjunto -> url ya descifrada
  var TRES_DIAS = 3 * 24 * 3600 * 1000, DOCE_H = 12 * 3600 * 1000;

  var quiereBT = false, quiereNet = false;
  var btActivo = false, vecinos = 0;
  var sb = null, canalRT = null, netConectado = false, primeraCarga = true;
  var enLinea = navigator.onLine !== false;
  var salida = [];
  var subiendo = false;
  var avisos = { bt: '', net: '' };
  var temporizadorAnuncio = 0;

  if (!nick) {
    nick = 'Anon' + Math.floor(100 + Math.random() * 900);
    almacen.set('nick', nick);
  }

  function idAleatorio() {
    var b = new Uint8Array(8);
    (window.crypto || window.msCrypto).getRandomValues(b);
    return Proto.aHex(b);
  }

  var guardarContactosPronto = (function () {
    var t = 0;
    return function () {
      clearTimeout(t);
      t = setTimeout(function () {
        var ids = Object.keys(contactos);
        if (ids.length > 300) {
          ids.sort(function (a, b) { return (contactos[b].visto || 0) - (contactos[a].visto || 0); });
          ids.slice(300).forEach(function (id) { delete contactos[id]; });
        }
        almacen.set('contactos', contactos);
      }, 1000);
    };
  })();

  // ------------------------------------------------------------ pantalla: mensajes
  function hora(ts) {
    try { return new Date(ts).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }

  function icono(tipo) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    function trazo(d) { var p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.appendChild(p); }
    if (tipo === 'bt') trazo('M6.5 7.5L17 17l-5 5V2l5 5L6.5 16.5');
    else if (tipo === 'candado') trazo('M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4');
    else trazo('M9 2h6v5H9zM2 17h6v5H2zM16 17h6v5h-6zM12 7v5M5 17v-5h14v5');
    return svg;
  }

  function pintarMensaje(m) {
    var lista = $('lista');
    var d = document.createElement('div');
    var esSOS = m.tipo === 'sos';
    var esPriv = m.tipo === 'priv';
    var claseVia = esSOS ? 'sos' : (m.via === 'yo' ? 'yo' : (esPriv ? 'via-priv' : 'via-' + m.via));
    d.className = 'msg ' + claseVia + (m.via === 'yo' && esPriv ? ' via-priv-yo' : '');
    d.setAttribute('data-id', m.id);
    var cab = document.createElement('div');
    cab.className = 'cab';
    if (esSOS) {
      var et = document.createElement('span');
      et.className = 'etiqueta';
      et.textContent = 'SOS';
      cab.appendChild(et);
    }
    var q = document.createElement('span');
    q.className = 'quien';
    q.textContent = m.via === 'yo' ? 'Tú' : m.nick;
    var h = document.createElement('span');
    h.className = 'hora';
    h.textContent = hora(m.ts);
    cab.appendChild(q);
    cab.appendChild(h);
    d.appendChild(cab);
    if (m.adj) {
      pintarAdjunto(m, d);
    } else {
      var t = document.createElement('div');
      t.className = 'cuerpo';
      t.textContent = m.text;
      d.appendChild(t);
    }
    if (esSOS && typeof m.lat === 'number' && typeof m.lon === 'number') {
      var a = document.createElement('a');
      a.href = 'https://www.google.com/maps?q=' + m.lat + ',' + m.lon;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'Ver ubicación (' + m.lat.toFixed(4) + ', ' + m.lon.toFixed(4) + ')';
      d.appendChild(a);
    }
    var via = '', ic = 'bt';
    if (esPriv) {
      via = 'Privado · cifrado' + (m.via === 'bt' ? ' · Bluetooth' : (m.via === 'net' ? ' · Internet' : ''));
      ic = 'candado';
    } else if (m.via === 'bt') {
      via = 'Vía Bluetooth · ' + (m.saltos > 1 ? m.saltos + ' saltos' : 'directo');
    } else if (m.via === 'net') {
      via = 'Vía Internet';
      ic = 'net';
    }
    if (via) {
      var o = document.createElement('div');
      o.className = 'origen';
      o.appendChild(icono(ic));
      var ot = document.createElement('span');
      ot.textContent = via;
      o.appendChild(ot);
      if (esPriv && m.via === 'yo') {
        var es = document.createElement('span');
        es.className = 'est est-' + (m.est || 'pen');
        es.textContent = estTexto(m.est);
        o.appendChild(es);
      }
      d.appendChild(o);
    }
    lista.appendChild(d);
    lista.scrollTop = lista.scrollHeight;
  }

  function estTexto(e) { return e === 'lei' ? '✓✓ Leído' : (e === 'ent' ? '✓✓ Entregado' : '✓ Enviado'); }

  function actualizarEstado(clave, id) {
    var h = historiales[clave] || [], m = null;
    for (var i = 0; i < h.length; i++) if (h[i].id === id) m = h[i];
    var el = document.querySelector('#lista [data-id="' + id + '"] .est');
    if (m && el) { el.className = 'est est-' + (m.est || 'pen'); el.textContent = estTexto(m.est); }
  }

  // ---- adjuntos: se descargan cifrados y se abren aquí, con la llave que venía en el mensaje privado
  function descargarAdjunto(a) {
    if (cacheAdj[a.u]) return Promise.resolve(cacheAdj[a.u]);
    if (!internetConfigurado()) return Promise.reject(new Error('Internet sin configurar'));
    return fetch(CFG.SUPABASE_URL + '/storage/v1/object/public/adjuntos/' + a.u).then(function (r) {
      if (!r.ok) throw new Error('El archivo ya no está disponible');
      return r.arrayBuffer();
    }).then(function (b) {
      return Proto.abrirAdjunto(new Uint8Array(b), a.kk, a.iv);
    }).then(function (bytes) {
      var url = URL.createObjectURL(new Blob([bytes], { type: a.m || 'application/octet-stream' }));
      cacheAdj[a.u] = url;
      return url;
    });
  }

  function pintarAdjunto(m, d) {
    var a = m.adj, caja = document.createElement('div');
    caja.className = 'adj adj-' + a.k;
    var info = document.createElement('div');
    info.className = 'adj-info';
    caja.appendChild(info);
    function mostrarArchivo(url) {
      info.textContent = '';
      if (a.k === 'f') {
        var im = document.createElement('img');
        im.src = url; im.alt = 'Foto';
        im.addEventListener('click', function () { $('visor-img').src = url; $('visor').hidden = false; asegurarCentinela(); });
        caja.appendChild(im);
      } else {
        var au = document.createElement('audio');
        au.controls = true; au.preload = 'metadata'; au.src = url;
        caja.appendChild(au);
        if (a.d) info.textContent = 'Nota de voz · ' + a.d + ' s';
      }
    }
    function cargar() {
      info.textContent = 'Descargando…';
      descargarAdjunto(a).then(mostrarArchivo, function (e) {
        info.textContent = '';
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'adj-btn';
        b.textContent = 'Descargar (necesita Internet)';
        b.addEventListener('click', function () { caja.removeChild(b); cargar(); });
        caja.appendChild(b);
      });
    }
    if (cacheAdj[a.u]) mostrarArchivo(cacheAdj[a.u]);
    else if (internetConfigurado() && enLinea) cargar();
    else {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'adj-btn';
      b.textContent = (a.k === 'f' ? 'Foto' : 'Nota de voz') + ' · descargar (necesita Internet)';
      b.addEventListener('click', function () { caja.removeChild(b); cargar(); });
      caja.appendChild(b);
    }
    d.appendChild(caja);
  }

  function sistema(texto) {
    var d = document.createElement('div');
    d.className = 'sistema';
    d.textContent = texto;
    $('lista').appendChild(d);
    $('lista').scrollTop = $('lista').scrollHeight;
  }

  function claveActual() { return vista === 'conv' ? 'p:' + convId : 'general'; }

  function pintarLista() {
    $('lista').textContent = '';
    (historiales[claveActual()] || []).forEach(pintarMensaje);
    $('lista').scrollTop = $('lista').scrollHeight;
  }

  function mostrar(clave, m) {
    vistos.add(m.id);
    var h = historiales[clave] = historiales[clave] || [];
    h.push(m);
    if (h.length > MAX_HISTORIAL) historiales[clave] = h.slice(-MAX_HISTORIAL);
    almacen.set('historiales', historiales);
    if (clave === claveActual() && (vista === 'general' || vista === 'conv')) {
      pintarMensaje(m);
    } else if (clave.indexOf('p:') === 0 && m.via !== 'yo') {
      var id = clave.slice(2);
      noLeidos[id] = (noLeidos[id] || 0) + 1;
      almacen.set('noLeidos', noLeidos);
      pintarBadge();
      if (vista === 'privados') pintarContactos();
    }
  }

  function pintarBadge() {
    var n = 0;
    Object.keys(noLeidos).forEach(function (k) { n += noLeidos[k] || 0; });
    $('badge-priv').textContent = n > 99 ? '99+' : String(n);
    $('badge-priv').hidden = n === 0;
  }

  // ------------------------------------------------------------ pantalla: estado
  function chip(id, texto, clase) {
    var e = $(id);
    e.textContent = texto;
    e.className = 'chip' + (clase ? ' ' + clase : '');
  }

  function internetConfigurado() {
    return !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  }

  function pintarEstado() {
    if (!quiereBT) chip('est-bt', 'Enlace BT: apagado', '');
    else if (!btActivo) chip('est-bt', 'Enlace BT: sin iniciar', 'mal');
    else if (vecinos > 0) chip('est-bt', 'Enlace BT: ' + vecinos + (vecinos === 1 ? ' nodo' : ' nodos'), 'ok');
    else chip('est-bt', 'Enlace BT: buscando', 'mal');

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

    var textoAviso = [erroresJS.length ? 'ERROR ' + erroresJS.slice(-3).join(' | ') : '', avisos.bt, avisos.net].filter(Boolean).join(' ');
    $('aviso').hidden = !textoAviso;
    $('aviso').textContent = textoAviso;
  }

  // ------------------------------------------------------------ vistas
  // ---- botón "atrás" de Android: cierra la foto, vuelve del chat a la lista y de ahí a General
  var centinela = false, ignorarPop = false;
  function asegurarCentinela() {
    if (centinela) return;
    try { history.pushState({ enjambre: 1 }, ''); centinela = true; } catch (e) { /* nada */ }
  }
  function liberarCentinela() {
    if (!centinela || vista !== 'general' || !$('visor').hidden || !$('grupo').hidden) return;
    centinela = false; ignorarPop = true;
    try { history.back(); } catch (e) { ignorarPop = false; }
  }
  function cerrarVisor() {
    $('visor').hidden = true;
    $('visor-img').removeAttribute('src');
    liberarCentinela();
  }
  function alAtras() {
    centinela = false;
    if (ignorarPop) { ignorarPop = false; return; }
    if (!$('grupo').hidden && codigoGrupo) { cerrarGrupo(); }
    else if (!$('visor').hidden) { cerrarVisor(); }
    else if (vista === 'conv') irA('privados');
    else if (vista === 'mapa' || vista === 'privados') irA('general');
    if (vista !== 'general' || !$('visor').hidden || !$('grupo').hidden) asegurarCentinela();
  }
  window.addEventListener('popstate', alAtras);

  function irA(v) {
    vista = v;
    var tab = (v === 'conv') ? 'privados' : v;
    var tabs = document.querySelectorAll('.tabs button[data-vista]');
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('activa', tabs[i].getAttribute('data-vista') === tab);
    var chat = (v === 'general' || v === 'conv');
    $('lista').hidden = !chat;
    $('form').hidden = !chat;
    $('vista-mapa').hidden = v !== 'mapa';
    $('vista-priv').hidden = v !== 'privados';
    $('cab-conv').hidden = v !== 'conv';
    $('barra-adj').hidden = v !== 'conv';
    $('panel-codigo').hidden = true;
    window.Mapa.activar(v === 'mapa');
    $('ph').textContent = v === 'conv' ? 'MENSAJE PRIVADO' : 'TRANSMITIR MENSAJE';
    if (chat) pintarLista();
    if (v === 'privados') pintarContactos();
    if (v === 'conv') pintarCabConv();
    if (v === 'general') liberarCentinela(); else asegurarCentinela();
  }

  function haceCuanto(ts) {
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return 'hace ' + s + ' s';
    if (s < 3600) return 'hace ' + Math.round(s / 60) + ' min';
    return 'hace ' + Math.round(s / 3600) + ' h';
  }

  function pintarContactos() {
    var ul = $('contactos');
    ul.textContent = '';
    var ids = Object.keys(contactos).filter(function (id) { return contactos[id].pubE; });
    function ultimoMsg(id) { var h = historiales['p:' + id]; return h && h.length ? h[h.length - 1] : null; }
    ids.sort(function (a, b) {
      var ma = ultimoMsg(a), mb = ultimoMsg(b);
      var ta = Math.max(ma ? ma.ts : 0, 0), tb = Math.max(mb ? mb.ts : 0, 0);
      if ((ta > 0) !== (tb > 0)) return tb > 0 ? 1 : -1;
      if (ta !== tb) return tb - ta;
      return (contactos[b].visto || 0) - (contactos[a].visto || 0);
    });
    ids.slice(0, 100).forEach(function (id) {
      var c = contactos[id];
      var li = document.createElement('li');
      var b = document.createElement('button');
      var enLin = Date.now() - (c.visto || 0) < TRES_MIN;
      b.className = enLin ? 'en-linea' : '';
      var nom = document.createElement('div');
      nom.className = 'nombre';
      nom.appendChild(document.createTextNode(c.nick || id.slice(0, 4)));
      if (c.verificado) {
        var v = document.createElement('span');
        v.className = 'ver';
        v.textContent = '✓ verificado';
        nom.appendChild(v);
      }
      if (noLeidos[id]) {
        var n = document.createElement('span');
        n.className = 'n';
        n.textContent = String(noLeidos[id]);
        nom.appendChild(n);
      }
      var est = document.createElement('div');
      est.className = 'estado-c';
      var por = [];
      if (Date.now() - (c.visto_bt || 0) < DIEZ_MIN) por.push('BT');
      if (Date.now() - (c.visto_net || 0) < DIEZ_MIN) por.push('RED');
      est.textContent = (enLin ? 'en línea' : haceCuanto(c.visto || 0)) + (por.length ? ' · ' + por.join('+') : '');
      var ult = document.createElement('div');
      ult.className = 'ultimo';
      var m = ultimoMsg(id);
      ult.textContent = m ? (m.via === 'yo' ? 'Tú: ' : '') + m.text : 'Sin mensajes. Toca para escribir.';
      b.appendChild(nom);
      b.appendChild(est);
      b.appendChild(ult);
      b.addEventListener('click', function () { abrirConversacion(id); });
      li.appendChild(b);
      ul.appendChild(li);
    });
    $('sin-contactos').hidden = ids.length > 0;
  }

  function abrirConversacion(id) {
    if (!contactos[id] || !contactos[id].pubE) return;
    convId = id;
    noLeidos[id] = 0;
    almacen.set('noLeidos', noLeidos);
    pintarBadge();
    irA('conv');
    marcarLeidos(id);
  }

  function pintarCabConv() {
    var c = contactos[convId];
    if (!c) return;
    $('conv-nick').textContent = c.nick || convId.slice(0, 4);
    var enLin = Date.now() - (c.visto || 0) < TRES_MIN;
    $('conv-estado').textContent = (enLin ? 'en línea' : haceCuanto(c.visto || 0)) + ' · cifrado de punta a punta' + (c.verificado ? ' · verificado' : '');
    $('btn-verificar').textContent = c.verificado ? 'Verificado ✓ (quitar)' : 'Marcar como verificado';
    $('btn-verificar').classList.toggle('ok', !!c.verificado);
  }

  function mostrarCodigo() {
    var c = contactos[convId];
    if (!c || !ident) return;
    var panel = $('panel-codigo');
    panel.hidden = !panel.hidden;
    if (panel.hidden) return;
    $('codigo-num').textContent = '…';
    Proto.codigoSeguridad(ident.pubE, Proto.deB64(c.pubE)).then(function (cod) { $('codigo-num').textContent = cod; });
  }

  // ------------------------------------------------------------ nodos para el mapa
  function nodosVisibles() {
    var ahora = Date.now(), out = [];
    Object.keys(contactos).forEach(function (id) {
      var c = contactos[id];
      var bt = ahora - (c.visto_bt || 0) < DIEZ_MIN;
      var net = ahora - (c.visto_net || 0) < DIEZ_MIN;
      if (!bt && !net) return;
      out.push({ id: id, nick: c.nick, saltos: c.saltos || 1, bt: bt, net: net, ultimo: c.visto || 0, verificado: !!c.verificado });
    });
    return out;
  }

  // ------------------------------------------------------------ Internet (Supabase)
  function iniciarInternet() {
    avisos.net = '';
    if (!internetConfigurado()) {
      avisos.net = 'Internet sin configurar (falta la URL y la clave de Supabase en config.js).';
      pintarEstado();
      return;
    }
    if (!ident || !grupo) return;
    if (!sb) sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
    if (canalRT) return;
    // Todo lo del grupo (público y privado) vive en un canal con nombre secreto; en modo "ambos" los privados
    // de otros miembros también se pasan a la malla.
    canalRT = sb.channel('enjambre-' + grupo.id.slice(0, 8))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'paquetes', filter: 'canal=eq.' + grupo.id },
        function (pl) { recibirFila(pl.new, true); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'identidades', filter: 'canal=eq.' + grupo.id },
        function (pl) { if (pl.new && pl.new.payload) recibirIdentidad(pl.new); })
      .subscribe(function (estado) {
        netConectado = (estado === 'SUBSCRIBED');
        pintarEstado();
        if (netConectado) {
          if (primeraCarga) { primeraCarga = false; cargarRecientes(); }
          anunciar();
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
    sb.from('paquetes').select('*').eq('canal', grupo.id).is('para', null).order('id', { ascending: false }).limit(30)
      .then(function (r) { if (r.data) r.data.reverse().forEach(function (f) { recibirFila(f, false); }); });
    sb.from('paquetes').select('*').eq('canal', grupo.id).eq('para', ident.id).order('id', { ascending: false }).limit(50)
      .then(function (r) { if (r.data) r.data.reverse().forEach(function (f) { recibirFila(f, false); }); });
    sb.from('identidades').select('*').eq('canal', grupo.id).gte('ts', Date.now() - DIEZ_MIN).limit(100)
      .then(function (r) { if (r.data) r.data.forEach(function (f) { recibirIdentidad(f); }); });
  }

  function recibirFila(f, enVivo) {
    if (!f || !f.msg_id || !f.payload) return;
    var p = { msgId: f.msg_id, ts: Number(f.ts), tipo: f.tipo, payload: Proto.deB64(f.payload), b64: f.payload, saltos: 0, recibido: Date.now() };
    alRecibir('net', p, enVivo);
  }

  function recibirIdentidad(f) {
    var p = { msgId: 'id' + f.id, ts: Number(f.ts), tipo: T.ANUNCIO, payload: Proto.deB64(f.payload), b64: f.payload, saltos: 0, recibido: Math.min(Date.now(), Number(f.ts) || Date.now()) };
    alRecibir('net', p, true);
  }

  function subirFila(tabla, fila) {
    if (!internetConfigurado()) return;
    if (tabla === 'identidades') {
      salida = salida.filter(function (x) { return !(x.tabla === 'identidades' && x.fila.id === fila.id); });
    }
    salida.push({ tabla: tabla, fila: fila, intentos: 0 });
    if (salida.length > 60) salida.shift();
    vaciarSalida();
  }

  function subirPaquete(p) {
    var para = null;
    if (p.tipo === T.PRIVADO) {
      var cab = Proto.cabeceraPrivado(p.payload);
      if (!cab) return;
      para = cab.para;
    }
    subirFila('paquetes', { msg_id: p.msgId, tipo: p.tipo, canal: grupo.id, para: para, payload: p.b64, ts: p.ts });
  }

  function vaciarSalida() {
    if (subiendo || !sb || !enLinea || salida.length === 0) return;
    subiendo = true;
    var item = salida[0];
    var q = item.tabla === 'identidades'
      ? sb.from('identidades').upsert(item.fila, { onConflict: 'id' })
      : sb.from('paquetes').upsert(item.fila, { onConflict: 'msg_id', ignoreDuplicates: true });
    q.then(function (r) {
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
  function paqueteDeNativo(e) {
    return { msgId: e.msgId, ts: Number(e.ts), tipo: e.tipo, payload: Proto.deB64(e.payload), b64: e.payload, saltos: e.saltos || 1, recibido: e.recibido || Date.now() };
  }

  function configurarEscuchasBT() {
    if (!Mesh) return;
    Mesh.addListener('message', function (e) { alRecibir('bt', paqueteDeNativo(e), true); });
    var anteriores = 0, t = 0;
    Mesh.addListener('estado', function (e) {
      btActivo = !!e.activo;
      vecinos = e.vecinos || 0;
      if (!btActivo && quiereBT) avisos.bt = 'El Bluetooth se apagó. Actívalo y cambia de modo para reiniciar la malla.';
      pintarEstado();
      if (vecinos > anteriores) {                                                 // saludar a quien acaba de conectarse
        clearTimeout(t); t = setTimeout(anunciar, 1500);
        setTimeout(function () { reenviarPendientes(true); entregarValija(); }, 4000);
      }
      anteriores = vecinos;
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) recuperar(); });
  }

  // Al volver a abrir la app: procesar lo que llegó con la pantalla apagada.
  function recuperar() {
    if (!Mesh || !btActivo) return;
    Mesh.recientes().then(function (r) {
      (r.mensajes || []).forEach(function (e) { alRecibir('bt', paqueteDeNativo(e), false); });
    }).catch(function () { /* nada */ });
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
      if (!e.anunciando) avisos.bt = 'Este teléfono no puede anunciarse por Bluetooth; solo se conectará a otros que sí.';
      if (ident) Mesh.setIdentidad({ id: ident.id }).catch(function () { });
      if (grupo) Mesh.setGrupo({ tag: Proto.aHex(grupo.tag) }).catch(function () { });
      anunciar();
    }).catch(function (err) {
      btActivo = false;
      avisos.bt = (err && err.message) ? err.message : 'No se pudo iniciar el Bluetooth.';
    }).then(pintarEstado);
  }

  function detenerBT() {
    avisos.bt = '';
    if (!Mesh || !btActivo) { btActivo = false; vecinos = 0; return Promise.resolve(); }
    return Mesh.stop().catch(function () { }).then(function () { btActivo = false; vecinos = 0; });
  }

  // ------------------------------------------------------------ recibir
  // Chat, SOS y anuncios llegan cifrados con la llave del grupo: si no abren, son de otro grupo y se ignoran.
  // (p.b64 conserva el paquete cifrado tal cual, para reenviarlo sin tocarlo.)
  function alRecibir(via, p, enVivo) {
    if (!grupo) return Promise.resolve();
    var listo;
    if (p.tipo === T.PRIVADO) listo = Promise.resolve(p);
    else if (p.tipo !== T.ANUNCIO && vistos.has(p.msgId)) return Promise.resolve();
    else listo = Proto.abrirGrupo(grupo, p.tipo, p.payload).then(function (claro) {
      if (!claro) return null;
      p.payload = claro;
      return p;
    });
    return listo.then(function (q) { return q ? procesar(via, q, enVivo) : null; })
      .catch(function () { /* paquete dañado: se ignora */ });
  }

  function puente(via, p, enVivo) {
    if (modo !== 'ambos') return;
    if (via === 'bt') {
      subirPaquete(p);
    } else if (via === 'net' && enVivo && btActivo && Mesh) {
      Mesh.send({ msgId: p.msgId, ts: p.ts, ttl: TTL, tipo: p.tipo, payload: p.b64 }).catch(function () { });
    }
  }

  function procesar(via, p, enVivo) {
    if (!ident) return Promise.resolve();
    if (p.tipo === T.ANUNCIO) return procesarAnuncio(via, p, enVivo);
    if (vistos.has(p.msgId)) return Promise.resolve();
    vistos.add(p.msgId);

    if (p.tipo === T.CHAT) {
      var c = Proto.leerChat(p.payload);
      if (!c) return Promise.resolve();
      mostrar('general', { id: p.msgId, nick: c.nick, text: c.text, ts: p.ts, via: via, saltos: p.saltos, tipo: 'chat' });
      window.Mapa.pulso(null);
      puente(via, p, enVivo);
    } else if (p.tipo === T.SOS) {
      var s = Proto.leerSOS(p.payload);
      if (!s) return Promise.resolve();
      mostrar('general', { id: p.msgId, nick: s.nick, text: s.text, ts: p.ts, via: via, saltos: p.saltos, tipo: 'sos', lat: s.lat, lon: s.lon });
      window.Mapa.pulso(null);
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
      puente(via, p, enVivo);
    } else if (p.tipo === T.PRIVADO) {
      var cab = Proto.cabeceraPrivado(p.payload);
      if (!cab) return Promise.resolve();
      if (cab.para !== ident.id) { puente(via, p, enVivo); if (via === 'bt') guardarEnValija(p); return Promise.resolve(); }
      return abrirPrivadoRecibido(via, p, cab, enVivo);
    }
    return Promise.resolve();
  }

  function abrirPrivadoRecibido(via, p, cab, enVivo) {
    var c = contactos[cab.de];
    if (!c || !c.pubE) {
      var lista = pendientes[cab.de] = pendientes[cab.de] || [];
      if (lista.length < 20) lista.push({ via: via, p: p, cab: cab, enVivo: enVivo });
      return Promise.resolve();
    }
    return Proto.abrirPrivado(ident, p.payload, cab.de, Proto.deB64(c.pubE)).then(function (m) {
      var o = m.o;
      if (o.k === 'a') { aplicarAcuse(cab.de, o); return; }
      var id = o.i || p.msgId;
      if (vistos.has(id)) {                       // repetido (reenvío): solo se vuelve a confirmar la entrega
        if (enVivo && o.i) enviarAcuse(cab.de, 'e', [o.i]);
        return;
      }
      var msg = { id: id, nick: c.nick || m.nick, ts: m.ts || p.ts, via: via, tipo: 'priv' };
      if ((o.k === 'f' || o.k === 'v') && o.u && o.kk && o.iv) {
        msg.adj = { k: o.k, u: String(o.u), kk: String(o.kk), iv: String(o.iv), m: String(o.m || ''), d: Number(o.d) || 0 };
        msg.text = o.k === 'f' ? '[FOTO]' : '[NOTA DE VOZ]';
      } else {
        msg.text = m.text;
      }
      mostrar('p:' + cab.de, msg);
      window.Mapa.pulso(cab.de);
      if (o.i) {
        enviarAcuse(cab.de, 'e', [o.i]);
        if (vista === 'conv' && convId === cab.de && !document.hidden) enviarAcuse(cab.de, 'l', [o.i]);
        else {
          var l = porLeer[cab.de] = (porLeer[cab.de] || []).concat([o.i]).slice(-50);
          porLeer[cab.de] = l;
          almacen.set('porLeer', porLeer);
        }
      }
    }, function () { /* no se pudo abrir: no era para este teléfono o fue alterado */ });
  }

  // Acuses: "e" = entregado, "l" = leído
  function aplicarAcuse(de, o) {
    var clave = 'p:' + de, h = historiales[clave] || [], ids = o.a || [], cambio = false;
    h.forEach(function (m) {
      if (m.via !== 'yo' || ids.indexOf(m.id) < 0) return;
      var nuevo = (o.e === 'l') ? 'lei' : 'ent';
      if (m.est === 'lei' || (m.est === 'ent' && nuevo === 'ent')) return;
      m.est = nuevo; cambio = true;
      actualizarEstado(clave, m.id);
    });
    var hubo = false;
    ids.forEach(function (i) { if (envios[i]) { delete envios[i]; hubo = true; } });
    if (hubo) almacen.set('envios', envios);
    if (cambio) almacen.set('historiales', historiales);
  }

  function enviarAcuse(para, e, ids) {
    var c = contactos[para];
    if (!c || !c.pubE || !ident || !ids.length) return;
    Proto.cifrarObjeto(ident, c.id, Proto.deB64(c.pubE), { n: nick, ts: Date.now(), i: idAleatorio(), k: 'a', e: e, a: ids })
      .then(function (payload) { emitir(T.PRIVADO, payload, { silencio: true }); })
      .catch(function () { /* nada */ });
  }

  function marcarLeidos(id) {
    var l = porLeer[id];
    if (!l || !l.length) return;
    delete porLeer[id];
    almacen.set('porLeer', porLeer);
    enviarAcuse(id, 'l', l);
  }

  // ---- mensajes pendientes: si el otro no estaba, se reintenta cuando aparezca
  function reenviarPendientes(forzar, para) {
    if (!quiereBT || !btActivo || !Mesh || vecinos < 1) return;
    var ahora = Date.now();
    Object.keys(envios).forEach(function (i) {
      var e = envios[i];
      if (ahora - e.ts > TRES_DIAS || e.n >= 40) { delete envios[i]; return; }
      if (para && e.para !== para) return;
      if (!forzar && ahora - e.ultimo < 90000) return;
      e.n++; e.ultimo = ahora;
      // mismo contenido cifrado, número de paquete nuevo (para que la malla no lo descarte como repetido)
      Mesh.send({ msgId: idAleatorio(), ts: ahora, ttl: TTL, tipo: T.PRIVADO, payload: e.b64 }).catch(function () { });
    });
    almacen.set('envios', envios);
  }

  function limpiarEnvios() {
    var ahora = Date.now();
    Object.keys(envios).forEach(function (i) { if (ahora - envios[i].ts > TRES_DIAS) delete envios[i]; });
    Object.keys(valija).forEach(function (k) { if (ahora - valija[k].ts > DOCE_H) delete valija[k]; });
    almacen.set('envios', envios);
    almacen.set('valija', valija);
  }

  // ---- valija: llevo conmigo privados de otros (cifrados, no los puedo leer) y los suelto cuando conozco gente nueva
  function guardarEnValija(p) {
    var k = Proto.claveCarga(p.payload);
    if (valija[k]) return;
    var ks = Object.keys(valija);
    if (ks.length >= 40) {
      ks.sort(function (a, b) { return valija[a].ts - valija[b].ts; });
      delete valija[ks[0]];
    }
    valija[k] = { b64: p.b64, ts: Date.now(), n: 0 };
    almacen.set('valija', valija);
  }

  function entregarValija() {
    if (!btActivo || !Mesh || vecinos < 1) return;
    var ahora = Date.now(), enviados = 0;
    Object.keys(valija).forEach(function (k) {
      var v = valija[k];
      if (ahora - v.ts > DOCE_H) { delete valija[k]; return; }
      if (v.n >= 3 || enviados >= 10) return;
      v.n++; enviados++;
      Mesh.send({ msgId: idAleatorio(), ts: ahora, ttl: 3, tipo: T.PRIVADO, payload: v.b64 }).catch(function () { });
    });
    almacen.set('valija', valija);
  }

  function procesarAnuncio(via, p, enVivo) {
    var antes = Object.keys(contactos).length;
    var c0 = null;
    // Si es el mismo anuncio repetido (latido), solo actualizar "visto"
    var conocidos = Object.keys(contactos);
    for (var i = 0; i < conocidos.length; i++) {
      if (contactos[conocidos[i]].lp === p.b64) { c0 = contactos[conocidos[i]]; break; }
    }
    if (c0) {
      marcarVisto(c0, via, p);
      return Promise.resolve();
    }
    return Proto.leerAnuncio(p.payload).then(function (a) {
      if (!a || a.id === ident.id) return;
      var c = contactos[a.id];
      if (c && a.ts < (c.ts || 0)) return;               // anuncio viejo
      var nuevo = !c || a.ts > (c.ts || 0);
      if (!c) c = contactos[a.id] = { id: a.id };
      c.nick = a.nick;
      c.pubE = Proto.aB64(a.pubE);
      c.pubS = Proto.aB64(a.pubS);
      c.ts = a.ts;
      c.lp = p.b64;
      marcarVisto(c, via, p);
      if (nuevo && modo === 'ambos') {
        if (via === 'bt') subirFila('identidades', { id: a.id, canal: grupo.id, payload: p.b64, ts: a.ts });
        else if (via === 'net' && enVivo && btActivo && Mesh) {
          Mesh.send({ msgId: idAleatorio(), ts: a.ts, ttl: 5, tipo: T.ANUNCIO, payload: p.b64 }).catch(function () { });
        }
      }
      // ¿Había privados esperando esta llave?
      var esperando = pendientes[a.id];
      if (esperando) {
        delete pendientes[a.id];
        esperando.forEach(function (x) { abrirPrivadoRecibido(x.via, x.p, x.cab, x.enVivo); });
      }
      if (Object.keys(contactos).length !== antes && vista === 'privados') pintarContactos();
    });
  }

  function marcarVisto(c, via, p) {
    var t = p.recibido || Date.now();
    var antesBT = c.visto_bt || 0;
    if (via === 'bt' && t - antesBT > 120000) {
      var cid = c.id;
      setTimeout(function () { reenviarPendientes(true, cid); }, 2500);
    }
    c.visto = Math.max(c.visto || 0, t);
    if (via === 'bt') { c.visto_bt = t; c.saltos = p.saltos || 1; }
    else c.visto_net = t;
    guardarContactosPronto();
    window.Mapa.refrescar();
  }

  // ------------------------------------------------------------ enviar
  function emitir(tipo, payload, op) {
    op = op || {};
    var msgId = idAleatorio(), ts = Date.now();
    vistos.add(msgId);
    var p = { msgId: msgId, ts: ts, tipo: tipo, payload: payload, b64: '' };
    if (tipo === T.PRIVADO) {                      // ya viene cifrado de punta a punta
      p.b64 = Proto.aB64(payload);
      salir(p, op);
    } else {                                       // lo público del grupo se cifra con la llave del grupo
      Proto.sellar(grupo, tipo, payload).then(function (sellado) {
        p.payload = sellado;
        p.b64 = Proto.aB64(sellado);
        salir(p, op);
      }, function () { if (!op.silencio) sistema('No se pudo cifrar el mensaje para el grupo.'); });
    }
    return p;
  }

  function salir(p, op) {
    if (quiereBT && btActivo && Mesh) {
      Mesh.send({ msgId: p.msgId, ts: p.ts, ttl: op.ttl || TTL, tipo: p.tipo, payload: p.b64 })
        .then(function (r) {
          window.Mapa.pulso('yo');
          if (!op.silencio && r && r.vecinos === 0 && !quiereNet) sistema('Nadie cerca por Bluetooth todavía: nadie recibió el mensaje.');
        })
        .catch(function (e) { if (!op.silencio) sistema('Bluetooth: ' + ((e && e.message) || 'no se pudo enviar.')); });
    }
    if (quiereNet) {
      if (!internetConfigurado()) { if (!op.silencio) sistema('Internet sin configurar: el mensaje no salió por Internet.'); }
      else subirPaquete(p);
    }
  }

  function enviarPublico(texto) {
    var p = emitir(T.CHAT, Proto.cuerpoChat(nick, texto));
    mostrar('general', { id: p.msgId, nick: nick, text: texto, ts: p.ts, via: 'yo', tipo: 'chat' });
  }

  // Todo privado lleva un id propio (i) para poder confirmar entrega y evitar repetidos.
  function enviarPrivadoObj(c, extra, vistaMsg) {
    var ts = Date.now(), i = idAleatorio();
    var o = { n: nick, ts: ts, i: i };
    Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return Proto.cifrarObjeto(ident, c.id, Proto.deB64(c.pubE), o).then(function (payload) {
      var p = emitir(T.PRIVADO, payload);
      envios[i] = { para: c.id, b64: p.b64, ts: ts, n: 0, ultimo: Date.now() };
      almacen.set('envios', envios);
      var m = { id: i, nick: nick, text: vistaMsg.text, ts: ts, via: 'yo', tipo: 'priv', est: 'pen' };
      if (vistaMsg.adj) m.adj = vistaMsg.adj;
      mostrar('p:' + c.id, m);
    });
  }

  function enviarPrivado(texto) {
    var c = contactos[convId];
    if (!c || !c.pubE || !ident) return;
    enviarPrivadoObj(c, { t: texto }, { text: texto }).catch(function () { sistema('No se pudo cifrar el mensaje.'); });
  }

  // ---- fotos y notas de voz (solo por Internet)
  function internetListo() { return quiereNet && internetConfigurado() && !!sb && enLinea; }

  function avisoAdj(t) { $('adj-estado').textContent = t || ''; }

  function enviarAdjunto(k, bytes, mime, dur) {
    var c = contactos[convId];
    if (!c || !c.pubE || !ident) return;
    if (!internetListo()) { sistema('Las fotos y notas de voz solo viajan por Internet. Usa el modo Internet o Ambos y conéctate.'); return; }
    avisoAdj('Cifrando y subiendo…');
    Proto.cifrarAdjunto(bytes).then(function (r) {
      var ruta = idAleatorio() + idAleatorio() + '.bin';
      return sb.storage.from('adjuntos').upload(ruta, new Blob([r.datos], { type: 'application/octet-stream' }), { contentType: 'application/octet-stream', upsert: false })
        .then(function (res) {
          if (res.error) throw res.error;
          return { k: k, u: ruta, kk: r.llave, iv: r.iv, m: mime, d: dur || 0 };
        });
    }).then(function (adj) {
      cacheAdj[adj.u] = URL.createObjectURL(new Blob([bytes], { type: mime }));
      var extra = { k: adj.k, u: adj.u, kk: adj.kk, iv: adj.iv, m: adj.m };
      if (adj.d) extra.d = adj.d;
      return enviarPrivadoObj(c, extra, { text: k === 'f' ? '[FOTO]' : '[NOTA DE VOZ]', adj: adj });
    }).then(function () { avisoAdj(''); }, function (e) {
      avisoAdj('');
      sistema('No se pudo enviar el adjunto: ' + ((e && e.message) || 'error'));
    });
  }

  function reducirFoto(file) {
    return new Promise(function (ok, mal) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var max = 1280, w = im.naturalWidth, h = im.naturalHeight, s = Math.min(1, max / Math.max(w, h));
        var cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(w * s)); cv.height = Math.max(1, Math.round(h * s));
        cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);   // al redibujar se pierde el EXIF (ubicación de la foto)
        URL.revokeObjectURL(url);
        cv.toBlob(function (b) {
          if (!b) { mal(new Error('No se pudo procesar la foto')); return; }
          b.arrayBuffer().then(function (ab) { ok(new Uint8Array(ab)); });
        }, 'image/jpeg', 0.72);
      };
      im.onerror = function () { URL.revokeObjectURL(url); mal(new Error('Foto no válida')); };
      im.src = url;
    });
  }

  var grab = null;
  function pintarGrab() {
    var b = $('btn-voz'), x = $('btn-cancelar-voz');
    if (!grab) { b.textContent = 'Voz'; b.classList.remove('grabando'); x.hidden = true; return; }
    var s = Math.floor((Date.now() - grab.t0) / 1000);
    b.textContent = '● ' + Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2) + ' · Enviar';
    b.classList.add('grabando');
    x.hidden = false;
  }

  function alternarGrabacion() {
    if (grab) { grab.rec.stop(); return; }
    if (!window.MediaRecorder || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { sistema('Este teléfono no puede grabar audio aquí.'); return; }
    if (!internetListo()) { sistema('Las notas de voz solo viajan por Internet. Usa el modo Internet o Ambos y conéctate.'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var mt = '';
      ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].some(function (t) {
        if (window.MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) { mt = t; return true; }
        return false;
      });
      var rec = new MediaRecorder(stream, mt ? { mimeType: mt, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 });
      var trozos = [];
      rec.ondataavailable = function (e) { if (e.data && e.data.size) trozos.push(e.data); };
      rec.onstop = function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        var g = grab, dur = Math.round((Date.now() - g.t0) / 1000);
        clearInterval(g.reloj);
        grab = null; pintarGrab();
        if (g.cancelado || dur < 1) return;
        var tipo = (rec.mimeType || mt || 'audio/webm').split(';')[0];
        new Blob(trozos, { type: tipo }).arrayBuffer().then(function (ab) { enviarAdjunto('v', new Uint8Array(ab), tipo, dur); });
      };
      grab = { rec: rec, t0: Date.now(), cancelado: false, reloj: setInterval(function () {
        pintarGrab();
        if (grab && Date.now() - grab.t0 > 60000) grab.rec.stop();
      }, 250) };
      rec.start();
      pintarGrab();
    }, function () { sistema('Sin permiso para usar el micrófono.'); });
  }

  function enviar(texto) {
    texto = (texto || '').trim().slice(0, 200);
    if (!texto) return;
    if (vista === 'conv') enviarPrivado(texto); else enviarPublico(texto);
  }

  function anunciar() {
    if (!ident) return;
    var ts = Date.now();
    if (!grupo) return;
    Proto.armarAnuncio(ident, nick, ts).then(function (payload) {
      return Proto.sellar(grupo, T.ANUNCIO, payload);
    }).then(function (payload) {
      var b64 = Proto.aB64(payload);
      if (quiereBT && btActivo && Mesh) {
        var id = idAleatorio();
        vistos.add(id);
        Mesh.send({ msgId: id, ts: ts, ttl: 5, tipo: T.ANUNCIO, payload: b64 }).catch(function () { });
        Mesh.setAnuncio({ payload: b64 }).catch(function () { });
      }
      if (quiereNet && internetConfigurado()) subirFila('identidades', { id: ident.id, canal: grupo.id, payload: b64, ts: ts });
    });
  }

  // ------------------------------------------------------------ SOS
  function lanzarSOS() {
    var campo = $('texto');
    var texto = ((vista === 'conv' ? '' : campo.value) || '').trim().slice(0, 120) || 'NECESITO AYUDA';
    if (vista !== 'conv') { campo.value = ''; sincronizarPantalla(); }
    irA('general');
    sistema('SOS: buscando tu ubicación…');
    var ubic = Geo
      ? Geo.getCurrentPosition({ enableHighAccuracy: true, timeout: 8000 }).then(function (pos) {
        return { la: Math.round(pos.coords.latitude * 1e5) / 1e5, lo: Math.round(pos.coords.longitude * 1e5) / 1e5 };
      }).catch(function () { sistema('Sin ubicación: el SOS sale sin ella.'); return null; })
      : Promise.resolve(null);
    ubic.then(function (u) {
      var cuerpo = { n: nick, t: texto };
      if (u) { cuerpo.la = u.la; cuerpo.lo = u.lo; }
      var p = emitir(T.SOS, Proto.cuerpoSOS(cuerpo));
      mostrar('general', { id: p.msgId, nick: nick, text: texto, ts: p.ts, via: 'yo', tipo: 'sos', lat: u ? u.la : null, lon: u ? u.lo : null });
      if (navigator.vibrate) navigator.vibrate(400);
    });
  }

  function configurarBotonSOS() {
    var b = $('btn-sos'), t = 0;
    function parar() { clearTimeout(t); b.classList.remove('cargando'); }
    b.addEventListener('pointerdown', function (ev) {
      ev.preventDefault();
      b.classList.add('cargando');
      t = setTimeout(function () { b.classList.remove('cargando'); lanzarSOS(); }, 1200);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (e) { b.addEventListener(e, parar); });
    b.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  // ------------------------------------------------------------ modos
  function aplicarModo() {
    quiereNet = (modo !== 'bluetooth');
    quiereBT = (modo !== 'internet');
    detenerInternet();                       // se vuelve a crear con el filtro que toca para este modo
    if (quiereNet) iniciarInternet();
    var p = quiereBT ? iniciarBT() : detenerBT();
    pintarEstado();
    return p.then(function () { pintarEstado(); anunciar(); });
  }

  function cambiarModo(nuevo) {
    if (nuevo === modo) return;
    modo = nuevo;
    almacen.set('modo', modo);
    aplicarModo();
  }

  // ------------------------------------------------------------ pantalla de escritura
  function sincronizarPantalla() {
    var campo = $('texto');
    var v = campo.value;
    var pos = campo.selectionStart;
    if (pos === null || pos === undefined) pos = v.length;
    $('antes').textContent = v.slice(0, pos);
    $('despues').textContent = v.slice(pos);
    $('c64').classList.toggle('escrito', v.length > 0);
  }

  // ------------------------------------------------------------ grupo privado
  var gModo = 'entrada', gCodigoNuevo = '';
  function formatearCodigo(c) { return Proto.normalizarCodigo(c).replace(/(.{4})(?=.)/g, '$1-'); }

  function pintarChipGrupo() {
    var b = $('btn-grupo');
    var n = Proto.normalizarCodigo(codigoGrupo);
    b.textContent = n ? 'Grupo: ····' + n.slice(-4) : 'Sin grupo';
  }

  function mostrarGrupo(modoG) {
    gModo = modoG;
    var g = $('grupo');
    g.hidden = false;
    var nodos = g.querySelectorAll('[data-g]');
    for (var i = 0; i < nodos.length; i++) {
      var m = nodos[i].getAttribute('data-g').split(' ');
      var ver = m.indexOf(modoG) >= 0 || (modoG === 'entrada' && !!codigoGrupo && m.indexOf('entrada-con-grupo') >= 0);
      nodos[i].hidden = !ver;
    }
    $('g-compartir').hidden = $('g-compartir').hidden || !navigator.share || modoG === 'entrada';
    if (modoG === 'entrada') {
      $('g-titulo').textContent = codigoGrupo ? 'Cambiar de grupo' : 'Grupo privado';
      $('g-texto').textContent = codigoGrupo
        ? 'Al cambiar de grupo se borran de este teléfono los contactos y los mensajes del grupo actual.'
        : 'Enjambre ya no tiene chat abierto. Solo ven y leen tus mensajes quienes tengan el código de tu grupo. Crea uno nuevo o escribe el que te pasaron.';
      $('g-codigo').value = '';
    } else if (modoG === 'nuevo') {
      $('g-titulo').textContent = 'Tu código de grupo';
      $('g-texto').textContent = 'Pásalo en persona o por un medio de confianza. Quien lo tenga puede entrar y leer todo. Si se filtra, crea otro grupo.';
      $('g-num').textContent = gCodigoNuevo;
    } else {
      $('g-titulo').textContent = 'Código del grupo';
      $('g-texto').textContent = 'Compártelo solo con quien quieras dentro. Todo lo del grupo va cifrado con este código.';
      $('g-num').textContent = formatearCodigo(codigoGrupo);
    }
    $('g-error').hidden = true;
    if (codigoGrupo) asegurarCentinela();
  }

  function cerrarGrupo() {
    if (!codigoGrupo) return;
    $('grupo').hidden = true;
    liberarCentinela();
  }

  function errorGrupo(t) { $('g-error').hidden = false; $('g-error').textContent = t; }

  function textoCodigo() { return gModo === 'nuevo' ? gCodigoNuevo : formatearCodigo(codigoGrupo); }

  function copiarCodigo() {
    var t = textoCodigo();
    var ok = function () { $('g-copiar').textContent = 'Copiado'; setTimeout(function () { $('g-copiar').textContent = 'Copiar código'; }, 1500); };
    var plan = function () {
      try {
        var r = document.createRange(); r.selectNodeContents($('g-num'));
        var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        if (document.execCommand('copy')) ok();
      } catch (e) { /* queda seleccionado para copiarlo a mano */ }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(ok, plan); else plan();
  }

  function guardarGrupo(codigo) {
    var norm = Proto.normalizarCodigo(codigo), viejo = Proto.normalizarCodigo(codigoGrupo);
    Proto.derivarGrupo(norm).then(function () {
      if (viejo && viejo === norm) { cerrarGrupo(); return; }
      if (viejo) {                                    // otro grupo: nada del anterior se queda en este teléfono
        ['contactos', 'noLeidos', 'historiales', 'envios', 'valija', 'porLeer'].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { /* nada */ } });
      } else {                                        // primera vez: se va el historial del antiguo chat abierto
        historiales.general = [];
        almacen.set('historiales', historiales);
      }
      almacen.set('grupo', formatearCodigo(norm));
      try { sessionStorage.setItem('sinIntro', '1'); } catch (e) { /* nada */ }
      var fin = function () { location.reload(); };
      if (Mesh && btActivo) Mesh.stop().then(fin, fin); else fin();
    }, function (e) { errorGrupo((e && e.message) || 'Código no válido.'); });
  }

  function configurarGrupo() {
    $('btn-grupo').addEventListener('click', function () { if (codigoGrupo) mostrarGrupo('ver'); else mostrarGrupo('entrada'); });
    $('g-crear').addEventListener('click', function () { gCodigoNuevo = Proto.codigoNuevo(); mostrarGrupo('nuevo'); });
    $('g-seguir').addEventListener('click', function () { guardarGrupo(gCodigoNuevo); });
    $('g-entrar').addEventListener('click', function () { guardarGrupo($('g-codigo').value); });
    $('g-codigo').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); guardarGrupo($('g-codigo').value); } });
    $('g-copiar').addEventListener('click', copiarCodigo);
    $('g-compartir').addEventListener('click', function () {
      try { navigator.share({ text: 'Entra a mi grupo privado de Enjambre con este código: ' + textoCodigo() }); } catch (e) { /* cancelado */ }
    });
    $('g-cambiar').addEventListener('click', function () { mostrarGrupo('entrada'); });
    $('g-cerrar').addEventListener('click', function () { if (gModo === 'entrada' && codigoGrupo) mostrarGrupo('ver'); else cerrarGrupo(); });
    if (navigator.share) $('g-compartir').hidden = false;
    pintarChipGrupo();
  }

  // ------------------------------------------------------------ borrado total
  function borrarTodo() {
    if (!window.confirm('¿Borrar TODO en este teléfono? Se eliminan mensajes, contactos y tu identidad. No se puede deshacer.')) return;
    var fin = function () { try { localStorage.clear(); } catch (e) { /* nada */ } location.reload(); };
    if (Mesh && btActivo) Mesh.stop().then(fin, fin); else fin();
  }

  // ------------------------------------------------------------ arranque
  function iniciar() {
    // Mensajes ya vistos (para no repetirlos)
    Object.keys(historiales).forEach(function (k) { historiales[k].forEach(function (m) { vistos.add(m.id); }); });

    var botones = document.querySelectorAll('.modos button');
    for (var i = 0; i < botones.length; i++) {
      botones[i].addEventListener('click', function (ev) { cambiarModo(ev.currentTarget.getAttribute('data-modo')); });
    }
    var tabs = document.querySelectorAll('.tabs button[data-vista]');
    for (var j = 0; j < tabs.length; j++) {
      tabs[j].addEventListener('click', function (ev) { irA(ev.currentTarget.getAttribute('data-vista')); });
    }
    $('btn-volver').addEventListener('click', function () { irA('privados'); });
    $('btn-foto').addEventListener('click', function () { $('archivo').click(); });
    $('archivo').addEventListener('change', function (ev) {
      var f = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!f) return;
      if (!internetListo()) { sistema('Las fotos solo viajan por Internet. Usa el modo Internet o Ambos y conéctate.'); return; }
      avisoAdj('Preparando foto…');
      reducirFoto(f).then(function (bytes) { enviarAdjunto('f', bytes, 'image/jpeg', 0); }, function (e) { avisoAdj(''); sistema((e && e.message) || 'No se pudo leer la foto.'); });
    });
    $('btn-voz').addEventListener('click', alternarGrabacion);
    $('btn-cancelar-voz').addEventListener('click', function () { if (grab) { grab.cancelado = true; grab.rec.stop(); } });
    $('visor').addEventListener('click', cerrarVisor);
    document.addEventListener('visibilitychange', function () { if (!document.hidden && vista === 'conv') marcarLeidos(convId); });
    $('btn-codigo').addEventListener('click', mostrarCodigo);
    $('btn-verificar').addEventListener('click', function () {
      var c = contactos[convId];
      if (!c) return;
      c.verificado = !c.verificado;
      almacen.set('contactos', contactos);
      pintarCabConv();
    });

    var nickBtn = $('btn-nick'), largo = 0, fueLargo = false;
    nickBtn.addEventListener('pointerdown', function () { fueLargo = false; largo = setTimeout(function () { fueLargo = true; borrarTodo(); }, 1500); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (e) { nickBtn.addEventListener(e, function () { clearTimeout(largo); }); });
    nickBtn.addEventListener('click', function () {
      if (fueLargo) return;
      var n = window.prompt('Tu apodo (máx. 16 letras).\nTip: mantén presionado este botón para borrar todo.', nick);
      if (n === null) return;
      n = n.trim().slice(0, 16);
      if (!n) return;
      nick = n;
      almacen.set('nick', nick);
      pintarEstado();
      anunciar();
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

    seguro('grupo', configurarGrupo);
    seguro('mapa', function () { window.Mapa.iniciar($('mapa'), nodosVisibles, function (id) { abrirConversacion(id); }); });
    seguro('sos', configurarBotonSOS);
    seguro('bluetooth', configurarEscuchasBT);
    pintarEstado();
    pintarBadge();
    pintarLista();

    // Identidad: se crea una vez y se queda en este teléfono.
    var g = almacen.get('identidad', null);
    var listo = g ? Promise.resolve(g) : Proto.nuevaIdentidad().then(function (n) { almacen.set('identidad', n); return n; });
    listo.then(Proto.cargarIdentidad).then(function (idn) {
      ident = idn;
      if (!codigoGrupo) {                              // sin grupo no se conecta a nada: primero el código
        mostrarGrupo('entrada');
        return new Promise(function () { });           // la página se recarga al entrar al grupo
      }
      return Proto.derivarGrupo(codigoGrupo).then(function (g) {
        grupo = g;
        return aplicarModo();
      });
    }).then(function () {
      temporizadorAnuncio = setInterval(anunciar, 60000);
      limpiarEnvios();
      setInterval(function () { reenviarPendientes(false); entregarValija(); limpiarEnvios(); }, 300000);
      setInterval(function () {
        if (vista === 'privados') pintarContactos();
        if (vista === 'conv') pintarCabConv();
      }, 15000);
    }).catch(function (e) {
      reportarError('inicio', e);
      avisos.net = 'No arrancó: ' + ((e && e.message) || e);
      pintarEstado();
    });
  }

  // GIF de inicio: se ve unos 3 s y se puede saltar tocándolo.
  (function () {
    var el = document.getElementById('intro');
    if (!el) return;
    try { if (sessionStorage.getItem('sinIntro')) { sessionStorage.removeItem('sinIntro'); el.parentNode.removeChild(el); return; } } catch (e) { /* nada */ }
    var quitado = false;
    function quitar() {
      if (quitado) return; quitado = true;
      el.classList.add('fuera');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 600);
    }
    el.addEventListener('click', quitar);
    setTimeout(quitar, 3200);
  })();

  document.addEventListener('DOMContentLoaded', iniciar);
})();
