/* Identidad, firmas y cifrado de Enjambre. Sin acceso a la pantalla ni a la red. */
(function (root) {
  'use strict';

  var subtle = (root.crypto || root.msCrypto).subtle;
  var enc = new TextEncoder();
  var dec = new TextDecoder();

  var TIPO = { CHAT: 0, SOS: 1, ANUNCIO: 2, PRIVADO: 3 };

  // ---------------------------------------------------------- utilidades
  function aB64(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }
  function deB64(b) {
    var s = atob(b), u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u;
  }
  function aHex(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += ('0' + u8[i].toString(16)).slice(-2);
    return s;
  }
  function deHex(h) {
    var u = new Uint8Array(h.length / 2);
    for (var i = 0; i < u.length; i++) u[i] = parseInt(h.substr(2 * i, 2), 16);
    return u;
  }
  function concat() {
    var n = 0, i;
    for (i = 0; i < arguments.length; i++) n += arguments[i].length;
    var out = new Uint8Array(n), off = 0;
    for (i = 0; i < arguments.length; i++) { out.set(arguments[i], off); off += arguments[i].length; }
    return out;
  }
  function aleatorio(n) {
    var u = new Uint8Array(n);
    (root.crypto || root.msCrypto).getRandomValues(u);
    return u;
  }
  function escribirU64(ts) {
    var b = new Uint8Array(8), v = new DataView(b.buffer);
    v.setUint32(0, Math.floor(ts / 4294967296));
    v.setUint32(4, ts >>> 0);
    return b;
  }
  function leerU64(u8, off) {
    var v = new DataView(u8.buffer, u8.byteOffset + off, 8);
    return v.getUint32(0) * 4294967296 + v.getUint32(4);
  }
  function comparar(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  }

  // ---------------------------------------------------------- identidad
  // Cada teléfono tiene dos llaves: una para cifrar (ECDH) y otra para firmar su anuncio (ECDSA).
  // Su ID son los primeros 8 bytes del hash de las dos llaves públicas, así que no se puede falsificar.
  function idDe(pubE, pubS) {
    return subtle.digest('SHA-256', concat(pubE, pubS)).then(function (h) {
      return aHex(new Uint8Array(h).slice(0, 8));
    });
  }

  function nuevaIdentidad() {
    var e, s;
    return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']).then(function (k) {
      e = k;
      return subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    }).then(function (k) {
      s = k;
      return Promise.all([
        subtle.exportKey('raw', e.publicKey), subtle.exportKey('raw', s.publicKey),
        subtle.exportKey('jwk', e.privateKey), subtle.exportKey('jwk', s.privateKey)
      ]);
    }).then(function (r) {
      var pubE = new Uint8Array(r[0]), pubS = new Uint8Array(r[1]);
      return idDe(pubE, pubS).then(function (id) {
        return { id: id, pubE: aB64(pubE), pubS: aB64(pubS), privE: r[2], privS: r[3] };
      });
    });
  }

  // Convierte lo guardado en el teléfono en llaves listas para usar.
  function cargarIdentidad(g) {
    return Promise.all([
      subtle.importKey('jwk', g.privE, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
      subtle.importKey('jwk', g.privS, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
    ]).then(function (k) {
      return { id: g.id, pubE: deB64(g.pubE), pubS: deB64(g.pubS), privE: k[0], privS: k[1] };
    });
  }

  // ---------------------------------------------------------- anuncio firmado
  // [pubE 65][pubS 65][ts 8][largo apodo 1][apodo][firma 64]
  function armarAnuncio(ident, nick, ts) {
    var nb = enc.encode(nick);
    if (nb.length > 32) nb = nb.slice(0, 32);
    var cuerpo = concat(ident.pubE, ident.pubS, escribirU64(ts), new Uint8Array([nb.length]), nb);
    return subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ident.privS, cuerpo).then(function (sig) {
      return concat(cuerpo, new Uint8Array(sig));
    });
  }

  function leerAnuncio(payload) {
    try {
      if (payload.length < 139 + 64) return Promise.resolve(null);
      var cuerpo = payload.slice(0, payload.length - 64);
      var sig = payload.slice(payload.length - 64);
      var pubE = cuerpo.slice(0, 65), pubS = cuerpo.slice(65, 130);
      var ts = leerU64(cuerpo, 130);
      var n = cuerpo[138];
      if (139 + n !== cuerpo.length) return Promise.resolve(null);
      var nick = dec.decode(cuerpo.slice(139, 139 + n));
      return subtle.importKey('raw', pubS, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
        .then(function (clave) {
          return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, clave, sig, cuerpo);
        }).then(function (ok) {
          if (!ok) return null;
          return subtle.importKey('raw', pubE, { name: 'ECDH', namedCurve: 'P-256' }, false, []).then(function () {
            return idDe(pubE, pubS);
          }).then(function (id) {
            return { id: id, pubE: pubE, pubS: pubS, ts: ts, nick: nick };
          });
        }).catch(function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  // ---------------------------------------------------------- mensajes privados
  var cacheClaves = {};

  function claveCompartida(ident, idOtro, pubEOtro) {
    var k = ident.id + ':' + idOtro;
    if (cacheClaves[k]) return cacheClaves[k];
    var p = subtle.importKey('raw', pubEOtro, { name: 'ECDH', namedCurve: 'P-256' }, false, []).then(function (pk) {
      return subtle.deriveBits({ name: 'ECDH', public: pk }, ident.privE, 256);
    }).then(function (bits) {
      return subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    }).then(function (hk) {
      var ids = [ident.id, idOtro].sort().join('');
      return subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('enjambre-v1:' + ids) },
        hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
    cacheClaves[k] = p;
    p.catch(function () { delete cacheClaves[k]; });
    return p;
  }

  // [para 8][de 8][iv 12][contenido cifrado + etiqueta]
  // El contenido es un objeto: {n: apodo, ts, i: id del mensaje, t: texto, k: clase, ...}
  //   k ausente = texto · 'a' = acuse (entregado/leído) · 'f' = foto · 'v' = nota de voz
  function cifrarObjeto(ident, idDest, pubEDest, obj) {
    return claveCompartida(ident, idDest, pubEDest).then(function (k) {
      var iv = aleatorio(12);
      var cab = concat(deHex(idDest), deHex(ident.id));
      var plano = enc.encode(JSON.stringify(obj));
      return subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: cab }, k, plano).then(function (ct) {
        return concat(cab, iv, new Uint8Array(ct));
      });
    });
  }

  function cifrarPrivado(ident, idDest, pubEDest, nick, texto, ts) {
    return cifrarObjeto(ident, idDest, pubEDest, { n: nick, t: texto, ts: ts });
  }

  function cabeceraPrivado(payload) {
    if (payload.length < 8 + 8 + 12 + 16) return null;
    return { para: aHex(payload.slice(0, 8)), de: aHex(payload.slice(8, 16)) };
  }

  // Identifica un mensaje privado aunque se reenvíe con otro número de paquete.
  function claveCarga(payload) { return aHex(payload.slice(0, 28)); }

  function abrirPrivado(ident, payload, idDe_, pubEDe) {
    return claveCompartida(ident, idDe_, pubEDe).then(function (k) {
      var cab = payload.slice(0, 16), iv = payload.slice(16, 28), ct = payload.slice(28);
      return subtle.decrypt({ name: 'AES-GCM', iv: iv, additionalData: cab }, k, ct);
    }).then(function (plano) {
      var o = JSON.parse(dec.decode(plano));
      return { nick: String(o.n || ''), text: String(o.t || ''), ts: Number(o.ts) || Date.now(), o: o };
    });
  }

  // ---------------------------------------------------------- adjuntos (fotos y voz)
  // Cada adjunto se cifra con su propia llave aleatoria. Al servidor solo llega texto ilegible;
  // la llave viaja dentro del mensaje privado, que va cifrado de punta a punta.
  function cifrarAdjunto(bytes) {
    var iv = aleatorio(12);
    return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']).then(function (k) {
      return subtle.exportKey('raw', k).then(function (raw) {
        return subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, bytes).then(function (ct) {
          return { datos: new Uint8Array(ct), llave: aB64(new Uint8Array(raw)), iv: aB64(iv) };
        });
      });
    });
  }

  function abrirAdjunto(datos, llaveB64, ivB64) {
    return subtle.importKey('raw', deB64(llaveB64), { name: 'AES-GCM' }, false, ['decrypt']).then(function (k) {
      return subtle.decrypt({ name: 'AES-GCM', iv: deB64(ivB64) }, k, datos);
    }).then(function (b) { return new Uint8Array(b); });
  }

  // Código para comparar en persona y confirmar que nadie se metió en medio.
  function codigoSeguridad(pubEMia, pubEOtro) {
    var orden = comparar(pubEMia, pubEOtro) <= 0 ? concat(pubEMia, pubEOtro) : concat(pubEOtro, pubEMia);
    return subtle.digest('SHA-256', orden).then(function (h) {
      var b = new Uint8Array(h), partes = [];
      for (var i = 0; i < 6; i++) {
        var n = ((b[2 * i] << 8) | b[2 * i + 1]) % 10000;
        partes.push(('000' + n).slice(-4));
      }
      return partes.join(' ');
    });
  }

  // ---------------------------------------------------------- grupo privado
  // Del código del grupo salen tres cosas: el nombre del canal (no se puede revertir al código),
  // una etiqueta corta para que Bluetooth ignore lo ajeno, y la llave que cifra todo lo del grupo.
  var ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // sin I, O, 0, 1 para no confundirlas
  function normalizarCodigo(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function codigoNuevo() {
    var r = aleatorio(12), s = '';
    for (var i = 0; i < 12; i++) {
      s += ALFABETO.charAt(r[i] & 31);
      if (i % 4 === 3 && i < 11) s += '-';
    }
    return s;
  }
  function derivarGrupo(codigo) {
    var norm = normalizarCodigo(codigo);
    if (norm.length < 8) return Promise.reject(new Error('El código es muy corto (mínimo 8 letras o números).'));
    return subtle.importKey('raw', enc.encode(norm), 'PBKDF2', false, ['deriveBits']).then(function (k) {
      return subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('enjambre-grupo-v1'), iterations: 120000 }, k, 384);
    }).then(function (bits) {
      var u = new Uint8Array(bits);
      return subtle.importKey('raw', u.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']).then(function (clave) {
        return { id: aHex(u.slice(32, 48)), tag: u.slice(32, 36), clave: clave };
      });
    });
  }
  // Lo público del grupo (chat, SOS, anuncios) viaja como [etiqueta 4][iv 12][cifrado]; el tipo va como dato autenticado.
  function sellar(grupo, tipo, cuerpo) {
    var iv = aleatorio(12);
    return subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: new Uint8Array([tipo]) }, grupo.clave, cuerpo).then(function (ct) {
      return concat(grupo.tag, iv, new Uint8Array(ct));
    });
  }
  function abrirGrupo(grupo, tipo, payload) {
    if (!grupo || payload.length < 4 + 12 + 16) return Promise.resolve(null);
    for (var i = 0; i < 4; i++) if (payload[i] !== grupo.tag[i]) return Promise.resolve(null);
    return subtle.decrypt({ name: 'AES-GCM', iv: payload.slice(4, 16), additionalData: new Uint8Array([tipo]) }, grupo.clave, payload.slice(16))
      .then(function (pt) { return new Uint8Array(pt); }, function () { return null; });
  }

  // ---------------------------------------------------------- cuerpos públicos
  function cuerpoChat(nick, texto) {
    var nb = enc.encode(nick).slice(0, 60);
    return concat(nb, new Uint8Array([0]), enc.encode(texto).slice(0, 900));
  }
  function leerChat(u8) {
    var i = u8.indexOf(0);
    if (i < 0) return null;
    return { nick: dec.decode(u8.slice(0, i)), text: dec.decode(u8.slice(i + 1)) };
  }
  function cuerpoSOS(obj) { return enc.encode(JSON.stringify(obj)); }
  function leerSOS(u8) {
    try {
      var o = JSON.parse(dec.decode(u8));
      return {
        nick: String(o.n || ''), text: String(o.t || ''),
        lat: typeof o.la === 'number' ? o.la : null, lon: typeof o.lo === 'number' ? o.lo : null
      };
    } catch (e) { return null; }
  }

  root.Proto = {
    TIPO: TIPO, aB64: aB64, deB64: deB64, aHex: aHex, deHex: deHex,
    nuevaIdentidad: nuevaIdentidad, cargarIdentidad: cargarIdentidad,
    armarAnuncio: armarAnuncio, leerAnuncio: leerAnuncio,
    cifrarPrivado: cifrarPrivado, cifrarObjeto: cifrarObjeto, cabeceraPrivado: cabeceraPrivado, abrirPrivado: abrirPrivado,
    claveCarga: claveCarga, cifrarAdjunto: cifrarAdjunto, abrirAdjunto: abrirAdjunto,
    codigoSeguridad: codigoSeguridad,
    normalizarCodigo: normalizarCodigo, codigoNuevo: codigoNuevo, derivarGrupo: derivarGrupo, sellar: sellar, abrirGrupo: abrirGrupo,
    cuerpoChat: cuerpoChat, leerChat: leerChat, cuerpoSOS: cuerpoSOS, leerSOS: leerSOS
  };
})(typeof window !== 'undefined' ? window : globalThis);
