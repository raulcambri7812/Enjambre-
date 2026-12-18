/* Mapa del enjambre: tú al centro, los demás en anillos según los saltos que los separan. */
(function (root) {
  'use strict';

  var COL = { bt: '#e8903a', net: '#7ccf5c', caqui: '#e6cf70', txt: '#e8e6d0', suave: '#8f917a' };
  var MAX_ANILLOS = 5;

  var cv, ctx, pedirNodos, alTocar;
  var activo = false, raf = 0, ultimo = 0;
  var w = 0, h = 0, dpr = 1, cx = 0, cy = 0, rMax = 0;
  var pos = {};        // id -> {x, y, tx, ty}
  var nodos = [];      // lista actual
  var anillos = 1;
  var pulsos = [];     // {de:{x,y}, a:{x,y}, t0, color} o {onda:true, t0}
  var temporizadorDatos = 0;

  function iniciar(canvas, fnNodos, fnTocar) {
    cv = canvas;
    ctx = cv.getContext('2d');
    pedirNodos = fnNodos;
    alTocar = fnTocar;
    cv.addEventListener('click', function (ev) {
      var r = cv.getBoundingClientRect();
      var x = ev.clientX - r.left, y = ev.clientY - r.top;
      var mejor = null, d2m = 28 * 28;
      nodos.forEach(function (n) {
        var p = pos[n.id];
        if (!p) return;
        var d2 = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
        if (d2 < d2m) { d2m = d2; mejor = n; }
      });
      if (mejor && alTocar) alTocar(mejor.id);
    });
    root.addEventListener('resize', function () { if (activo) medir(); });
  }

  function medir() {
    var r = cv.getBoundingClientRect();
    dpr = Math.min(2, root.devicePixelRatio || 1);
    w = Math.max(1, Math.round(r.width));
    h = Math.max(1, Math.round(r.height));
    cv.width = w * dpr;
    cv.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cx = w / 2;
    cy = h / 2 - 8;
    rMax = Math.max(40, Math.min(w, h) / 2 - 38);
    disponer();
  }

  function activar(v) {
    activo = !!v;
    cancelAnimationFrame(raf);
    clearInterval(temporizadorDatos);
    if (activo) {
      medir();
      temporizadorDatos = setInterval(disponer, 2000);
      raf = requestAnimationFrame(bucle);
    }
  }

  // Radio de cada anillo: el primero no pega con el centro.
  function radio(k) {
    return anillos <= 1 ? rMax * 0.62 : rMax * (0.3 + 0.7 * (k - 1) / (anillos - 1));
  }

  // Calcula a dónde va cada nodo.
  function disponer() {
    nodos = pedirNodos ? pedirNodos() : [];
    var grupos = {};
    var hayRed = false, maxSaltos = 1;
    nodos.forEach(function (n) {
      if (n.bt) { n.anillo = Math.max(1, Math.min(MAX_ANILLOS, n.saltos || 1)); maxSaltos = Math.max(maxSaltos, n.anillo); }
      else { n.anillo = -1; hayRed = true; }
    });
    anillos = maxSaltos + (hayRed ? 1 : 0);
    nodos.forEach(function (n) {
      if (n.anillo === -1) n.anillo = anillos;
      (grupos[n.anillo] = grupos[n.anillo] || []).push(n);
    });
    Object.keys(grupos).forEach(function (k) {
      var g = grupos[k].sort(function (a, b) { return a.id < b.id ? -1 : 1; });
      var r = radio(+k);
      g.forEach(function (n, i) {
        var ang = (2 * Math.PI * i / g.length) + (+k) * 0.9 - Math.PI / 2;
        n.tx = cx + r * Math.cos(ang);
        n.ty = cy + r * Math.sin(ang);
        n.ang = ang;
        var p = pos[n.id];
        if (!p) pos[n.id] = { x: cx, y: cy, tx: n.tx, ty: n.ty };
        else { p.tx = n.tx; p.ty = n.ty; }
      });
    });
    var vivos = {};
    nodos.forEach(function (n) { vivos[n.id] = 1; });
    Object.keys(pos).forEach(function (id) { if (!vivos[id]) delete pos[id]; });
  }

  function pulso(id) {
    if (!activo) return;
    if (id === 'yo') {
      nodos.forEach(function (n) {
        if (n.bt && n.anillo === 1 && pos[n.id]) pulsos.push({ de: { x: cx, y: cy }, a: pos[n.id], t0: Date.now(), color: COL.caqui });
      });
      pulsos.push({ onda: true, t0: Date.now(), color: COL.caqui });
    } else if (id && pos[id]) {
      var n = nodos.filter(function (x) { return x.id === id; })[0];
      pulsos.push({ de: pos[id], a: { x: cx, y: cy }, t0: Date.now(), color: n && n.bt ? COL.bt : COL.net });
    } else {
      pulsos.push({ onda: true, t0: Date.now(), color: COL.bt });
    }
    if (pulsos.length > 40) pulsos.splice(0, pulsos.length - 40);
  }

  // ------------------------------------------------------------ dibujo
  function bucle(t) {
    if (!activo) return;
    raf = requestAnimationFrame(bucle);
    if (t - ultimo < 33) return;
    ultimo = t;
    dibujar();
  }

  function texto(s, x, y, color, px, alin) {
    ctx.font = '500 ' + px + 'px "IBM Plex Mono", monospace';
    ctx.fillStyle = color;
    ctx.textAlign = alin || 'center';
    ctx.fillText(s, x, y);
  }

  function dibujar() {
    ctx.clearRect(0, 0, w, h);
    var ahora = Date.now();

    // Cuadrícula
    ctx.strokeStyle = 'rgba(230,207,112,0.05)';
    ctx.lineWidth = 1;
    for (var gx = 0; gx < w; gx += 30) { ctx.beginPath(); ctx.moveTo(gx + .5, 0); ctx.lineTo(gx + .5, h); ctx.stroke(); }
    for (var gy = 0; gy < h; gy += 30) { ctx.beginPath(); ctx.moveTo(0, gy + .5); ctx.lineTo(w, gy + .5); ctx.stroke(); }

    // Anillos guía
    var hayRed = nodos.some(function (n) { return !n.bt; });
    for (var k = 1; k <= anillos; k++) {
      var r = radio(k);
      ctx.setLineDash([4, 7]);
      ctx.strokeStyle = (hayRed && k === anillos) ? 'rgba(124,207,92,0.30)' : 'rgba(232,144,58,0.22)';
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, 6.2832); ctx.stroke();
      ctx.setLineDash([]);
      var etq = (hayRed && k === anillos) ? 'INTERNET' : (k + (k === 1 ? ' SALTO' : ' SALTOS'));
      texto(etq, cx, cy - r - 4, 'rgba(143,145,122,0.8)', 10);
    }

    // Enlaces
    nodos.forEach(function (n) {
      var p = pos[n.id];
      if (!p) return;
      p.x += (p.tx - p.x) * 0.18;
      p.y += (p.ty - p.y) * 0.18;
      var edad = (ahora - n.ultimo) / 1000;
      n.alfa = edad < 150 ? 1 : Math.max(0.35, 1 - (edad - 150) / 450);
      var destino = { x: cx, y: cy };
      var dash = [];
      var color = n.bt ? COL.bt : COL.net;
      if (n.bt && n.anillo > 1) {
        var mejor = null, dm = 9;
        nodos.forEach(function (o) {
          if (o.bt && o.anillo === n.anillo - 1 && pos[o.id]) {
            var d = Math.abs(Math.atan2(Math.sin(o.ang - n.ang), Math.cos(o.ang - n.ang)));
            if (d < dm) { dm = d; mejor = o; }
          }
        });
        if (mejor) destino = pos[mejor.id];
        dash = [5, 6];
      } else if (!n.bt) {
        dash = [2, 6];
      }
      ctx.globalAlpha = n.alfa * (n.bt ? 0.75 : 0.5);
      ctx.strokeStyle = color;
      ctx.lineWidth = n.anillo === 1 && n.bt ? 2 : 1.5;
      ctx.setLineDash(dash);
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(destino.x, destino.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    });

    // Pulsos de mensajes
    pulsos = pulsos.filter(function (u) { return ahora - u.t0 < 1100; });
    pulsos.forEach(function (u) {
      var f = (ahora - u.t0) / 1100;
      if (u.onda) {
        ctx.globalAlpha = (1 - f) * 0.5;
        ctx.strokeStyle = u.color; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, 20 + f * rMax, 0, 6.2832); ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        var x = u.de.x + (u.a.x - u.de.x) * f, y = u.de.y + (u.a.y - u.de.y) * f;
        ctx.shadowColor = u.color; ctx.shadowBlur = 12;
        ctx.fillStyle = u.color;
        ctx.beginPath(); ctx.arc(x, y, 4, 0, 6.2832); ctx.fill();
        ctx.shadowBlur = 0;
      }
    });

    // Nodos
    nodos.forEach(function (n) {
      var p = pos[n.id];
      if (!p) return;
      var c = n.bt ? COL.bt : COL.net;
      ctx.globalAlpha = n.alfa;
      if (n.bt && n.net) {
        ctx.strokeStyle = COL.net; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, 17, 0, 6.2832); ctx.stroke();
      }
      ctx.shadowColor = c; ctx.shadowBlur = 10;
      ctx.fillStyle = '#0a0d09';
      ctx.strokeStyle = c; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(p.x, p.y, 11, 0, 6.2832); ctx.fill(); ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = c;
      ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, 6.2832); ctx.fill();
      var nombre = (n.nick || n.id.slice(0, 4)).toUpperCase().slice(0, 10) + (n.verificado ? ' ✓' : '');
      texto(nombre, p.x, p.y + 30, COL.txt, 11);
      ctx.globalAlpha = 1;
    });

    // Tú, al centro
    ctx.save();
    ctx.translate(cx, cy);
    ctx.shadowColor = COL.caqui; ctx.shadowBlur = 16;
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#0a0d09'; ctx.strokeStyle = COL.caqui; ctx.lineWidth = 3;
    ctx.fillRect(-14, -14, 28, 28); ctx.strokeRect(-14, -14, 28, 28);
    ctx.shadowBlur = 0;
    ctx.fillStyle = COL.caqui; ctx.fillRect(-5, -5, 10, 10);
    ctx.restore();
    texto('TÚ', cx, cy + 34, COL.caqui, 11);

    // Datos y leyenda
    var nbt = nodos.filter(function (n) { return n.bt; }).length;
    var nnet = nodos.filter(function (n) { return n.net; }).length;
    texto('NODOS ' + nodos.length + '  ·  BT ' + nbt + '  ·  RED ' + nnet, 14, 22, COL.txt, 12, 'left');
    if (nodos.length === 0) {
      texto('SIN NODOS TODAVÍA', cx, cy + 70, COL.suave, 13);
      texto('Cuando otros teléfonos con Enjambre', cx, cy + 92, COL.suave, 11);
      texto('estén cerca, aparecerán aquí.', cx, cy + 108, COL.suave, 11);
    }
    var ly = h - 14;
    ctx.fillStyle = COL.bt; ctx.fillRect(14, ly - 8, 9, 9); texto('BLUETOOTH', 28, ly, COL.suave, 10, 'left');
    ctx.fillStyle = COL.net; ctx.fillRect(112, ly - 8, 9, 9); texto('INTERNET', 126, ly, COL.suave, 10, 'left');
    texto('TOCA UN NODO PARA ESCRIBIRLE', w - 14, ly, COL.suave, 10, 'right');
  }

  root.Mapa = { iniciar: iniciar, activar: activar, pulso: pulso, refrescar: function () { if (activo) disponer(); } };
})(window);
