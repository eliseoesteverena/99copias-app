// escalas.js — precios por cantidad en el wizard: aviso del primer tramo + modal "Ver escalas de precios".
//
// Módulo compartido por impresion-rapida/app.js y fotos/app.js. Lo cargan ELLOS, bajo demanda y solo si
// algún producto de la categoría tiene escalas (si no hay, este archivo ni se descarga). No depende de
// ningún markup de las páginas: crea sus propios elementos y sus estilos.
//
// API (window.EscalasUI):
//   crearAviso({ anchor, where, getProductos, getCantidades, getCantidadesDoble, getMoney, unidadSing, unidadPlural }) → { actualizar() }
//       Muestra "Hay precios por cantidad. [Ver escalas de precios]" SOLO mientras el pedido tenga algún
//       producto con escalas cuya cantidad total esté en su primer tramo. Cualquier otro caso: oculto.
//   abrirModal({ productos, cantidades, cantidadesDoble, money, unidadSing, unidadPlural })
//       Tabla de tramos de cada producto con escalas; marca el tramo del pedido actual si lo hay.
//   conEscalas(productos), enPrimerTramo(productos, cantidades)  (utilidades, para pruebas)
//
// `producto.escalas` = [{ desde, precio }] (lo manda /api/productos); el "hasta" se deduce (desde del
// siguiente − 1) y el último tramo es abierto. Espejo de lo que cobra functions/api/lib/precio.js.
// FAZ: si el producto tiene precios de doble faz (`escalas_doble` y/o `precio_doble`) cobra por HOJA de papel y
// el modal muestra una lista para simple faz y otra para doble faz, cada una con sus propias hojas.
// `cantidades` = cantidad que determina el tramo de la lista de simple (o carillas en productos sin doble faz);
// `cantidadesDoble` = hojas doble faz por producto.
(function (global) {
  'use strict';

  function listaDe(p, faz) {
    var a = p ? (faz === 'doble' ? p.escalas_doble : p.escalas) : null;
    return (Array.isArray(a) ? a.slice() : []).sort(function (x, y) { return x.desde - y.desde; });
  }
  function tramosDe(p) { return listaDe(p, 'simple'); }
  // ¿Cobra por hoja con precios propios de doble faz?
  function tieneDoble(p) {
    return !!p && (p.precio_doble != null || listaDe(p, 'doble').length > 0);
  }
  // Primarios con al menos 2 tramos en alguna lista (con uno solo no hay "escala" que mostrar).
  function conEscalas(productos) {
    return (productos || []).filter(function (p) {
      return p && p.jerarquia === 'primario' && (listaDe(p, 'simple').length >= 2 || listaDe(p, 'doble').length >= 2);
    });
  }
  function dentroDelPrimero(tramos, c) { return tramos.length >= 2 && c > 0 && c < tramos[1].desde; }
  // Productos del pedido cuya cantidad (>0) todavía está dentro del primer tramo de alguna de sus listas.
  function enPrimerTramo(productos, cantidades, cantidadesDoble) {
    return conEscalas(productos).filter(function (p) {
      return dentroDelPrimero(listaDe(p, 'simple'), (cantidades && cantidades[p.codigo]) || 0) ||
             dentroDelPrimero(listaDe(p, 'doble'), (cantidadesDoble && cantidadesDoble[p.codigo]) || 0);
    });
  }
  function nombreCorto(p) {
    return String(p.descripcion || p.codigo || '').replace(/\s*\((?:carilla|foto|copia)s?\)\s*$/i, '').trim();
  }
  function tramoActual(t, cantidad) {
    var el = null;
    if (!(cantidad > 0)) return null;
    t.forEach(function (x) { if (x.desde <= cantidad) el = x; });
    return el;
  }

  var ESTILOS = [
    '.escalas-aviso{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;box-sizing:border-box;width:100%;flex:0 0 100%;',
    'margin:10px 0;padding:10px 14px;font-size:.9rem;line-height:1.35;color:var(--ink,#141312);',
    'background:var(--paper,#fff);border:var(--line,1.5px solid #141312);border-radius:var(--r-md,10px)}',
    '.escalas-aviso[hidden]{display:none}',
    '.escalas-aviso-btn{appearance:none;background:none;border:0;padding:6px 2px;margin:-6px 0;font:inherit;font-weight:600;',
    'color:inherit;text-decoration:underline;text-underline-offset:3px;cursor:pointer;min-height:32px}',
    '.escalas-modal-fondo{position:fixed;inset:0;z-index:1000;display:flex;align-items:flex-end;justify-content:center;',
    'background:rgba(20,19,18,.55);padding:0}',
    '.escalas-modal{box-sizing:border-box;width:100%;max-width:460px;max-height:88vh;overflow:auto;padding:20px 18px 18px;',
    'background:var(--paper,#fff);color:var(--ink,#141312);border:var(--line,1.5px solid #141312);',
    'border-radius:var(--r-md,10px) var(--r-md,10px) 0 0}',
    '@media(min-width:560px){.escalas-modal-fondo{align-items:center;padding:16px}.escalas-modal{border-radius:var(--r-md,10px)}}',
    '.escalas-modal h2{margin:0 0 4px;font-size:1.15rem}',
    '.escalas-modal .escalas-sub{margin:0 0 14px;font-size:.88rem;opacity:.8}',
    '.escalas-modal h3{margin:14px 0 6px;font-size:.98rem}',
    '.escalas-modal h4{margin:10px 0 4px;font-size:.86rem;font-weight:600;opacity:.75}',
    '.escalas-fijo{margin:4px 0 0;font-size:.92rem}',
    '.escalas-tabla{width:100%;border-collapse:collapse;font-size:.92rem}',
    '.escalas-tabla th{text-align:left;font-weight:600;font-size:.8rem;opacity:.7;padding:4px 8px}',
    '.escalas-tabla th:last-child,.escalas-tabla td:last-child{text-align:right}',
    '.escalas-tabla td{padding:8px;border-top:1px solid rgba(20,19,18,.18)}',
    '.escalas-tabla tr.es-actual td{background:var(--yellow,#f2b705);font-weight:700}',
    '.escalas-tag{display:inline-block;margin-left:6px;padding:1px 6px;font-size:.7rem;font-weight:700;',
    'border:1px solid currentColor;border-radius:999px;vertical-align:1px}',
    '.escalas-nota{margin:14px 0 0;font-size:.82rem;opacity:.8}',
    '.escalas-cerrar{display:block;width:100%;margin-top:16px;padding:12px;font:inherit;font-weight:700;cursor:pointer;',
    'color:var(--ink,#141312);background:var(--yellow,#f2b705);border:var(--line,1.5px solid #141312);border-radius:var(--r-md,10px)}'
  ].join('');

  function inyectarEstilos() {
    if (document.getElementById('escalas-ui-estilos')) return;
    var st = document.createElement('style');
    st.id = 'escalas-ui-estilos';
    st.textContent = ESTILOS;
    document.head.appendChild(st);
  }

  function el(tag, cls, texto) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (texto !== undefined) n.textContent = texto;
    return n;
  }

  function cerrarModal() {
    var f = document.getElementById('escalas-modal-fondo');
    if (f) f.dispatchEvent(new CustomEvent('escalas:cerrar'));
  }

  function abrirModal(opts) {
    inyectarEstilos();
    cerrarModal();
    var money = opts.money || function (n) { return '$' + Math.round(n).toLocaleString('es-AR'); };
    var sing = opts.unidadSing || 'unidad';
    var plural = opts.unidadPlural || 'unidades';
    var productos = conEscalas(opts.productos);
    var cantidades = opts.cantidades || {};
    var previo = document.activeElement;
    var overflowPrevio = document.body.style.overflow;

    var fondo = el('div', 'escalas-modal-fondo');
    fondo.id = 'escalas-modal-fondo';
    var caja = el('div', 'escalas-modal');
    caja.setAttribute('role', 'dialog');
    caja.setAttribute('aria-modal', 'true');
    caja.setAttribute('aria-labelledby', 'escalas-modal-titulo');
    var h = el('h2', null, 'Precios por cantidad');
    h.id = 'escalas-modal-titulo';
    caja.appendChild(h);
    var haySimple = productos.some(function (p) { return !tieneDoble(p); });
    caja.appendChild(el('p', 'escalas-sub', productos.some(tieneDoble) && !haySimple
      ? 'El precio por hoja baja según la cantidad de hojas que pedís de cada producto.'
      : 'El precio por ' + sing + ' baja según la cantidad total que pedís de cada producto.'));

    if (!productos.length) {
      caja.appendChild(el('p', null, 'Por ahora no hay precios por cantidad.'));
    }
    var cantDoble = opts.cantidadesDoble || {};
    var hayFaz = productos.some(tieneDoble);
    // Bloque de una lista: tabla si tiene tramos; si no, el precio fijo en una línea.
    function bloque(p, titulo, tramos, precioFijo, cantidad, sing2, plural2) {
      if (titulo) caja.appendChild(el('h4', null, titulo));
      if (tramos.length < 2) {
        caja.appendChild(el('p', 'escalas-fijo', 'Precio por ' + sing2 + ': ' + money(tramos.length ? tramos[0].precio : precioFijo)));
        return;
      }
      var actual = tramoActual(tramos, cantidad || 0);
      var tabla = el('table', 'escalas-tabla');
      var cab = el('tr');
      cab.appendChild(el('th', null, 'Cantidad (' + plural2 + ')'));
      cab.appendChild(el('th', null, 'Precio por ' + sing2));
      var thead = el('thead'); thead.appendChild(cab); tabla.appendChild(thead);
      var tbody = el('tbody');
      tramos.forEach(function (t, i) {
        var sig = tramos[i + 1];
        var rango = !sig ? t.desde + ' o más' : (sig.desde - 1 === t.desde ? String(t.desde) : t.desde + ' a ' + (sig.desde - 1));
        var tr = el('tr', actual && actual.desde === t.desde ? 'es-actual' : '');
        var c1 = el('td', null, rango);
        if (actual && actual.desde === t.desde) c1.appendChild(el('span', 'escalas-tag', 'Tu pedido'));
        tr.appendChild(c1);
        tr.appendChild(el('td', null, money(t.precio)));
        tbody.appendChild(tr);
      });
      tabla.appendChild(tbody);
      caja.appendChild(tabla);
    }
    productos.forEach(function (p) {
      caja.appendChild(el('h3', null, nombreCorto(p)));
      if (tieneDoble(p)) {
        bloque(p, 'Simple faz', listaDe(p, 'simple'), p.precio, cantidades[p.codigo], 'hoja', 'hojas');
        bloque(p, 'Doble faz (cada hoja tiene 2 carillas)', listaDe(p, 'doble'), p.precio_doble, cantDoble[p.codigo], 'hoja', 'hojas');
      } else {
        bloque(p, null, tramosDe(p), p.precio, cantidades[p.codigo], sing, plural);
      }
    });
    if (productos.length) {
      caja.appendChild(el('p', 'escalas-nota',
        'Se suman todos los archivos del pedido: el precio del tramo se aplica a todas las ' + (hayFaz ? 'hojas' : plural) + ' de ese producto, no solo a las que superan el mínimo.'));
      if (hayFaz) {
        caja.appendChild(el('p', 'escalas-nota',
          'Las hojas simple faz y doble faz se cuentan por separado, cada una con su lista de precios. Una hoja doble faz lleva dos carillas, una por lado.'));
      }
    }
    var btn = el('button', 'escalas-cerrar', 'Entendido');
    btn.type = 'button';
    caja.appendChild(btn);
    fondo.appendChild(caja);
    document.body.appendChild(fondo);
    document.body.style.overflow = 'hidden';
    btn.focus();

    function cerrar() {
      document.removeEventListener('keydown', onKey, true);
      if (fondo.parentNode) fondo.parentNode.removeChild(fondo);
      document.body.style.overflow = overflowPrevio;
      if (previo && typeof previo.focus === 'function') previo.focus();
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); cerrar(); }
      else if (e.key === 'Tab') { e.preventDefault(); btn.focus(); } // único elemento enfocable
    }
    document.addEventListener('keydown', onKey, true);
    btn.addEventListener('click', cerrar);
    fondo.addEventListener('click', function (e) { if (e.target === fondo) cerrar(); });
    fondo.addEventListener('escalas:cerrar', cerrar);
  }

  function crearAviso(opts) {
    var nodo = null;
    function montar() {
      var ancla = opts.anchor && opts.anchor();
      if (!ancla || !ancla.parentNode) return false;
      inyectarEstilos();
      nodo = el('div', 'escalas-aviso');
      nodo.setAttribute('role', 'note');
      nodo.appendChild(el('span', null, 'Hay precios por cantidad.'));
      var b = el('button', 'escalas-aviso-btn', 'Ver escalas de precios');
      b.type = 'button';
      b.addEventListener('click', function () {
        abrirModal({
          productos: opts.getProductos(), cantidades: opts.getCantidades(),
          cantidadesDoble: opts.getCantidadesDoble ? opts.getCantidadesDoble() : {},
          money: opts.getMoney && opts.getMoney(), unidadSing: opts.unidadSing, unidadPlural: opts.unidadPlural
        });
      });
      nodo.appendChild(b);
      if (opts.where === 'before') ancla.parentNode.insertBefore(nodo, ancla);
      else ancla.parentNode.insertBefore(nodo, ancla.nextSibling);
      return true;
    }
    return {
      // Muestra u oculta el aviso según el pedido actual. El elemento se crea recién la primera vez que corresponde mostrarlo.
      actualizar: function () {
        var visible = enPrimerTramo(opts.getProductos(), opts.getCantidades(), opts.getCantidadesDoble ? opts.getCantidadesDoble() : {}).length > 0;
        if (!visible) { if (nodo) nodo.hidden = true; return; }
        if (!nodo && !montar()) return;
        nodo.hidden = false;
      }
    };
  }

  global.EscalasUI = { crearAviso: crearAviso, abrirModal: abrirModal, conEscalas: conEscalas, enPrimerTramo: enPrimerTramo };
})(window);
