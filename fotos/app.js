/* =========================================================
   ESTADO GLOBAL
   ========================================================= */
const LS_CLIENTE = 'fotos.cliente';
const LS_DIRECCION = 'fotos.direccion';

const state = {
  step: 1,
  productos: [],           // catálogo desde /api/productos?categoria=fotos — un producto por tamaño
  cliente: JSON.parse(localStorage.getItem(LS_CLIENTE) || 'null'),
  // Todas las fotos de este pedido suben bajo la misma carpeta en R2 (subidas/{sesionSubida}/...).
  // Es la ubicación definitiva: el pedido guarda esas keys tal cual (no se mueven al confirmar).
  sesionSubida: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)),
  activePhotoId: null, // id de la foto mostrada actualmente en el editor full-size del Paso 1
  checkoutConfirmado: false, // true una vez que /api/trabajos + /api/checkout responden OK — oculta "Atrás" para siempre en esta sesión
  miPerfil: null,            // { perfil, ultima_entrega } — de /api/mi-perfil (Caso C)
  datosEditadosAMano: false, // una vez que el cliente toca "Editar", no lo volvemos a colapsar solo
};

let fileIdCounter = 0;
// id -> { file, thumbUrl(original), naturalW, naturalH, settings:{...}, editState:{...},
//         r2Key, subiendo, errorSubida, subidaBlob(último jpg exportado que corresponde al r2Key actual) }
const files = new Map();

// Cada proyecto/formulario "es" una categoría — esto es lo único que identifica cuál.
// Un tamaño de foto = un producto = un código de catálogo (ej. "10x15_comun").
const CATEGORIA = 'fotos';

// Paso de Entrega (zona + turno fusionados) — módulo compartido, ver entrega.js.
// Fotos no tiene "carillas" — usamos la cantidad total de copias como medida
// de volumen para la anticipación de producción (mismo criterio que ya usaba
// selectFecha()/renderResumenFinal() antes de esta reescritura).
const entrega = createEntregaStep({
  mount: document.getElementById('entregaMount'),
  categoria: CATEGORIA,
  carillasProvider: () => {
    let total = 0;
    files.forEach(entry => { total += copiasDe(entry); });
    return total;
  },
  // Cantidad por producto (tamaño = producto), para las reglas de producción por producto.
  // 'suelto' es el acabado fijo que manda armarPayloadTrabajo(), igual que lo cuenta el servidor.
  cargaProvider: () => {
    const carga = {};
    files.forEach(entry => {
      const copias = copiasDe(entry);
      const tamano = entry.settings.tamano;
      if (tamano) carga[tamano] = (carga[tamano] || 0) + copias;
      carga.suelto = (carga.suelto || 0) + copias;
    });
    return carga;
  },
  onValidChange: () => updateNavState(),
});

/* =========================================================
   CÁLCULO DE PRECIO
   ========================================================= */
// Precio simple: un producto por tamaño, se cobra por copia (no hay "carillas" en fotos).
function productoPorCodigo(codigo) {
  return state.productos.find(p => p.codigo === codigo);
}
function precioPorCodigo(codigo) {
  const p = productoPorCodigo(codigo);
  return p ? p.precio : 0;
}
// "10x15_comun" -> "10 x 15 cm". Si el patrón no matchea, se muestra la descripción del catálogo.
function labelTamano(p) {
  const m = p.codigo.match(/^(\d+)x(\d+)/i);
  return m ? `${m[1]} x ${m[2]} cm` : p.descripcion;
}
function copiasDe(entry) { return entry.settings.copias || 1; }
function hayEscalas() { return state.productos.some(p => p.escalas && p.escalas.length); }

// --- Aviso "hay precios por cantidad" + modal "Ver escalas de precios" (módulo compartido /escalas.js) ---
// Solo existe si algún producto de la categoría tiene escalas: si no hay, no se descarga el módulo ni se
// crea ningún elemento. Se muestra únicamente mientras el pedido está en el primer tramo de algún producto.
let avisoEscalas = null;
let escalasUIEstado = 'sin-cargar'; // 'sin-cargar' | 'cargando' | 'lista' | 'error'
function actualizarAvisoEscalas() {
  if (!hayEscalas()) return;
  if (escalasUIEstado === 'error') return;
  if (!window.EscalasUI) {
    if (escalasUIEstado === 'sin-cargar') {
      escalasUIEstado = 'cargando';
      const s = document.createElement('script');
      s.src = '/escalas.js';
      s.onload = () => { escalasUIEstado = 'lista'; if (!window.EscalasUI) console.warn('[escalas] /escalas.js cargó pero no define EscalasUI (¿devolvió otra página?)'); actualizarAvisoEscalas(); };
      s.onerror = () => { escalasUIEstado = 'error'; console.warn('[escalas] no se pudo cargar /escalas.js: el aviso de precios por cantidad no se mostrará'); }; // el wizard funciona igual, solo sin el aviso
      document.head.appendChild(s);
    }
    return;
  }
  if (!avisoEscalas) {
    avisoEscalas = window.EscalasUI.crearAviso({
      // Debajo del carrusel de miniaturas, como hijo del editor (no dentro del contenedor del carrusel, que puede recortar).
      anchor: () => document.querySelector('.pe-filmstrip-wrap') || document.getElementById('peFilmstrip'),
      where: 'after',
      getProductos: () => state.productos,
      getCantidades: copiasPorTamano,
      getMoney: () => money,
      unidadSing: 'foto',
      unidadPlural: 'fotos',
    });
  }
  avisoEscalas.actualizar();
}

// Diagnóstico: en la consola del navegador, ejecutar  __escalasDiag()  para ver por qué se muestra u oculta el aviso.
window.__escalasDiag = () => ({
  version: 'escalas-v5',
  productosConEscalas: state.productos.filter(p => p.escalas && p.escalas.length).map(p => p.codigo + ' (' + p.escalas.length + ' tramos)'),
  cantidades: copiasPorTamano(),
  moduloCargado: !!window.EscalasUI,
  estadoCarga: escalasUIEstado,
  ancla: !!document.querySelector('.pe-filmstrip-wrap') || document.getElementById('peFilmstrip'),
  avisoEnPantalla: !!document.querySelector('.escalas-aviso'),
  avisoVisible: !!(document.querySelector('.escalas-aviso') && !document.querySelector('.escalas-aviso').hidden),
});

// ESCALAS POR CANTIDAD — espejo de tramoPara() en functions/api/lib/precio.js (el servidor manda).
// Tramo = el de mayor `desde` <= cantidad; sin escalas se usa productos.precio.
function tramoPara(producto, cantidad) {
  const escalas = (producto && producto.escalas) || [];
  if (!escalas.length) return { precio: producto ? producto.precio : 0, desde: null };
  let elegido = null;
  escalas.forEach(e => { if (e.desde <= cantidad && (!elegido || e.desde > elegido.desde)) elegido = e; });
  if (!elegido) elegido = escalas.reduce((a, b) => (b.desde < a.desde ? b : a));
  return { precio: elegido.precio, desde: elegido.desde };
}

// Copias de cada tamaño en TODO el pedido (de eso depende el tramo de precio; en fotos
// cada copia = 1 "carilla", igual que lo cuenta el servidor).
function copiasPorTamano() {
  const m = {};
  files.forEach(entry => {
    const t = entry.settings.tamano;
    if (t) m[t] = (m[t] || 0) + copiasDe(entry);
  });
  return m;
}

// `cantidades` (opcional) = resultado de copiasPorTamano(); pasarlo al recorrer todas las fotos.
function calcularFoto(entry, cantidades) {
  const copias = copiasDe(entry);
  const codigo = entry.settings.tamano;
  const producto = productoPorCodigo(codigo);
  const cant = cantidades || copiasPorTamano();
  const tramo = producto ? tramoPara(producto, cant[codigo] || copias) : { precio: 0, desde: null };
  const precioUnidad = tramo.precio;
  const total = copias * precioUnidad;
  return { copias, precioUnidad, escalaDesde: tramo.desde, total };
}
function calcularTotalPedido() {
  let total = 0;
  const cantidades = copiasPorTamano();
  files.forEach(entry => { total += calcularFoto(entry, cantidades).total; });
  return total;
}
function money(n) {
  n = Number(n);
  if (!Number.isFinite(n)) n = 0; // defensa: nunca mostrar $NaN si algún dato viene incompleto
  return '$' + Math.round(n).toLocaleString('es-AR');
}

/* =========================================================
   API
   ========================================================= */
async function apiGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Error de red (' + res.status + ')');
  return res.json();
}
async function apiPost(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || ('Error de red (' + res.status + ')'));
  }
  return res.json();
}

async function loadProductos() {
  try {
    const catalogoCrudo = await apiGet('/api/productos?categoria=' + encodeURIComponent(CATEGORIA));
    // El endpoint devuelve también productos transversales (categoria_id NULL,
    // ej. "Anillado", "Suelto", "Abrochado" — acabados del catálogo de
    // impresión). Fotos no tiene acabados: nos quedamos solo con productos
    // cuyo código matchea el patrón de tamaño ("10x15_comun", "13x18_mate", etc).
    state.productos = catalogoCrudo.filter(p => /^\d+x\d+/i.test(p.codigo));
    // Ordenamos por área (ancho×alto) para que el selector quede de menor a mayor.
    state.productos.sort((a, b) => {
      const da = (a.codigo.match(/^(\d+)x(\d+)/i) || []).slice(1).map(Number);
      const db = (b.codigo.match(/^(\d+)x(\d+)/i) || []).slice(1).map(Number);
      const areaA = da.length === 2 ? da[0] * da[1] : 0;
      const areaB = db.length === 2 ? db[0] * db[1] : 0;
      return areaA - areaB;
    });
    if (!state.productos.length) {
      console.error('No hay ningún producto de tamaño habilitado para la categoría', CATEGORIA);
    }
  } catch (err) {
    console.error('No se pudo cargar el catálogo de productos:', err);
    document.getElementById('rejectedAlert').textContent =
      'No pudimos cargar los precios en este momento. Probá recargar la página.';
    document.getElementById('rejectedAlert').style.display = 'flex';
  }
}

// Caso C (HANDOFF_AUTENTICACION_Y_FLUJO.md sección 5): perfil_fiscal + zona
// del último pedido, para pre-cargar en vez de partir de cero. Nunca falla
// el flujo si esto no vuelve nada (invitado, o cuenta nueva sin pedidos).
async function loadMiPerfil() {
  try {
    state.miPerfil = await apiGet('/api/mi-perfil');
  } catch (err) {
    console.error('No se pudo cargar el perfil (no bloquea el pedido):', err);
    state.miPerfil = { perfil: null, ultima_entrega: null };
  }
  if (state.miPerfil.ultima_entrega) {
    entrega.setUltimaEntrega(state.miPerfil.ultima_entrega);
  }
}

function truncarNombre(nombre, max) {
  if (nombre.length <= max) return nombre;
  return nombre.slice(0, max - 1) + '…';
}

/* =========================================================
   FOTOS — carga, edición (crop/zoom/B&N) y subida a R2
   ========================================================= */
const TAMANO_MAXIMO_BYTES = 50 * 1024 * 1024; // 50 MB — debe coincidir con functions/api/lib/r2.js

// Valores por defecto para una foto recién agregada. Ya no hay UI de
// "ajustes para todas las fotos" — cada foto se configura individualmente
// desde el editor (tamaño/copias en pe-specs-row, B&N en la barra de
// iconos), así que acá solo definimos con qué arranca antes de que el
// usuario la toque.
function valoresPorDefectoFoto() {
  return {
    copias: 1,
    tamano: (state.productos[0] || {}).codigo,
    byn: false,
  };
}

function setModoEditorFotos(activo) {
  document.documentElement.classList.toggle('is-photo-editor', activo);
  document.body.classList.toggle('is-photo-editor', activo);
}

function estadoEdicionInicial() {
  return {
    scale: 1,
    // panFracX/Y: desplazamiento como fracción del margen disponible
    // (currW-frameW)/2, rango [-1,1], 0=centrado. Independiente de resolución
    // a propósito: el mismo estado sirve para dibujar el preview a cualquier
    // tamaño de pantalla Y para exportar en base al tamaño natural de la
    // foto, sin que dependan una de la otra.
    panFracX: 0, panFracY: 0,
    rotated: false,   // gira el MARCO de recorte 90° (no la imagen) — ej. papel
                       // vertical con una foto horizontal adentro, o viceversa
    flipH: false,      // espejo horizontal de la imagen
    brightness: 1, contrast: 1, saturate: 1,
    byn: false,
  };
}

// Filtro CSS/canvas compartido entre el preview en vivo y la exportación final.
// El "Blanco y negro" del prototipo no es solo desaturar: es un look de foto
// en B&N con más contraste y un leve empujón de brillo (ver fotos_final.html,
// updateVisuals()) — grayscale(100%) se agrega ENCIMA de brillo/contraste/
// saturación base, no los reemplaza.
function construirFiltroCss(st) {
  let filt = `brightness(${st.brightness}) contrast(${st.contrast}) saturate(${st.saturate})`;
  if (st.byn) filt += ` grayscale(100%) contrast(1.5) brightness(1.05)`;
  return filt;
}

// Relación de ancho/alto del marco de recorte para el tamaño elegido de una
// foto, considerando el flag "rotated" (invierte ancho/alto del producto).
function targetRatioDe(entry) {
  const dims = String(entry.settings.tamano).match(/^(\d+)x(\d+)/i);
  let ratio = dims ? (parseFloat(dims[1]) / parseFloat(dims[2])) : 1;
  if (entry.editState.rotated) ratio = 1 / ratio;
  return ratio;
}

// Dado un frame de ancho×alto (en cualquier unidad: px de pantalla o px
// naturales — la fórmula es la misma) y el estado de edición, devuelve el
// tamaño base de la imagen (la escala mínima que cubre el frame, "cover")
// más los límites de paneo en esa misma unidad.
function geometriaEncuadre(entry, frameW, frameH, natW, natH) {
  let baseW, baseH;
  if ((natW / natH) > (frameW / frameH)) { baseH = frameH; baseW = frameH * (natW / natH); }
  else { baseW = frameW; baseH = frameW / (natW / natH); }
  const st = entry.editState;
  const currW = baseW * st.scale, currH = baseH * st.scale;
  const maxPanX = Math.max(0, (currW - frameW) / 2);
  const maxPanY = Math.max(0, (currH - frameH) / 2);
  const panX = st.panFracX * maxPanX;
  const panY = st.panFracY * maxPanY;
  return { baseW, baseH, currW, currH, maxPanX, maxPanY, panX, panY };
}

function addFiles(fileListObj) {
  const accepted = [], rejected = [], demasiadoGrandes = [];
  Array.from(fileListObj).forEach(f => {
    if (!f.type.startsWith('image/')) { rejected.push(f); return; }
    if (f.size > TAMANO_MAXIMO_BYTES) { demasiadoGrandes.push(f); return; }
    accepted.push(f);
  });
  const alertEl = document.getElementById('rejectedAlert');
  const motivos = [];
  if (rejected.length) motivos.push(`${rejected.length === 1 ? 'este archivo no es una imagen válida' : 'estos archivos no son imágenes válidas'}: ${rejected.map(f => f.name).join(', ')}`);
  if (demasiadoGrandes.length) motivos.push(`${demasiadoGrandes.length === 1 ? 'esta foto supera' : 'estas fotos superan'} los 50 MB: ${demasiadoGrandes.map(f => f.name).join(', ')}`);
  if (motivos.length) {
    alertEl.textContent = 'No pudimos cargar ' + motivos.join(' · ');
    alertEl.style.display = 'flex';
  } else {
    alertEl.style.display = 'none';
  }
  if (!state.productos.length) return; // sin catálogo no podemos asignar tamaño/precio
  const g = valoresPorDefectoFoto();
  const newIds = [];
  accepted.forEach(f => {
    const id = 'f' + (++fileIdCounter);
    const thumbUrl = URL.createObjectURL(f);
    // Imagen cargada en memoria, independiente del <img> visible en el stage
    // (que solo existe para la foto activa) — permite exportar cualquier
    // foto (incluida una que no se esté viendo) al confirmar el Paso 1.
    const imgOffscreen = new Image();
    imgOffscreen.src = thumbUrl;
    const entry = {
      file: f, thumbUrl, imgOffscreen, naturalW: 0, naturalH: 0,
      thumbSmallUrl: null, // se completa async abajo — el filmstrip usa thumbUrl como fallback mientras tanto
      settings: { copias: g.copias, tamano: g.tamano },
      editState: { ...estadoEdicionInicial(), byn: g.byn },
      // La subida a R2 ya no ocurre por edición — se sube una única vez cuando
      // el usuario confirma el Paso 1 tocando "Continuar" (ver subirTodasLasFotos()).
      r2Key: null, subiendo: false, errorSubida: null,
    };
    files.set(id, entry);
    newIds.push(id);
    // El filmstrip no necesita la resolución completa — generamos una
    // versión reducida una sola vez (no depende del recorte/filtros, que
    // pueden cambiar después) para no forzar al navegador a decodificar y
    // reescalar el original en cada miniatura visible.
    imgOffscreen.addEventListener('load', () => {
      generarThumbnailPequeno(imgOffscreen).then(url => {
        if (!url || !files.has(id)) return;
        entry.thumbSmallUrl = url;
        if (peEls.filmstrip) renderFilmstrip();
      });
    }, { once: true });
  });
  if (accepted.length) {
    setModoEditorFotos(true);
    if (!state.activePhotoId || !files.has(state.activePhotoId)) {
      state.activePhotoId = newIds[0];
    }
    renderEditor();
  }
  updateNavState();
}

// Genera una versión reducida (máx. 160px en el lado más largo) de una
// imagen ya cargada, para usar como miniatura del filmstrip sin decodificar
// el archivo original a tamaño completo en cada una.
function generarThumbnailPequeno(imgEl, maxDim = 160) {
  return new Promise(resolve => {
    const natW = imgEl.naturalWidth, natH = imgEl.naturalHeight;
    if (!natW || !natH) return resolve(null);
    const scale = Math.min(1, maxDim / Math.max(natW, natH));
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgEl, 0, 0, w, h);
    canvas.toBlob(blob => resolve(blob ? URL.createObjectURL(blob) : null), 'image/jpeg', 0.72);
  });
}

// Exporta el recorte + ajustes actuales de una foto a un Blob JPEG. Usa el
// tamaño ORIGINAL de la imagen como referencia del encuadre (no el tamaño en
// pantalla) — así el resultado es siempre a la máxima resolución disponible
// de la foto, sea o no la que se está mostrando en el editor en ese momento.
function exportarFotoBlob(id) {
  return new Promise(resolve => {
    const entry = files.get(id);
    const img = entry && entry.imgOffscreen;
    if (!entry || !img || !img.naturalWidth) return resolve(null);
    const natW = img.naturalWidth, natH = img.naturalHeight;
    // El "frame" de referencia es el propio tamaño natural de la imagen,
    // recortado a la relación de aspecto del producto elegido (respetando
    // rotated). Como frameW×frameH y natW×natH comparten la misma escala de
    // base (ambos definidos en píxeles naturales), geometriaEncuadre() cubre
    // exactamente ese frame sin ningún factor de conversión con pantalla.
    const targetRatio = targetRatioDe(entry);
    let frameW, frameH;
    if (targetRatio > (natW / natH)) { frameW = natW; frameH = natW / targetRatio; }
    else { frameH = natH; frameW = natH * targetRatio; }
    const { baseW, baseH, panX, panY } = geometriaEncuadre(entry, frameW, frameH, natW, natH);
    const st = entry.editState;
    const scX = natW / (baseW * st.scale);
    const scY = natH / (baseH * st.scale);
    const srcX = (baseW * st.scale / 2 - frameW / 2 - panX) * scX;
    const srcY = (baseH * st.scale / 2 - frameH / 2 - panY) * scY;
    const srcW = frameW * scX, srcH = frameH * scY;
    // Tope de resolución de exportación: 300 DPI cubre incluso el tamaño más
    // grande del catálogo (20x25cm ≈ 2360x2950px), así que 3000px de lado
    // mayor es un techo generoso. Sin esto, una foto de cámara de 48MP se
    // exportaba y subía igual de "grande" que si fuera a imprimirse en un
    // póster — pesando varios MB más de lo necesario y haciendo mucho más
    // lento tanto el drawImage/filtro (que procesa por píxel de SALIDA, no
    // de entrada) como la subida por red.
    const MAX_EXPORT_DIM = 3000;
    let outW = Math.max(1, Math.round(srcW));
    let outH = Math.max(1, Math.round(srcH));
    if (Math.max(outW, outH) > MAX_EXPORT_DIM) {
      const factor = MAX_EXPORT_DIM / Math.max(outW, outH);
      outW = Math.max(1, Math.round(outW * factor));
      outH = Math.max(1, Math.round(outH * factor));
    }
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.filter = construirFiltroCss(st);
    if (st.flipH) {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    // drawImage lee el recorte a resolución original (srcW/srcH) pero lo
    // dibuja ya reducido al tamaño final (canvas.width/height) — el
    // remuestreo queda a cargo del propio drawImage en un solo paso.
    ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.92);
  });
}

// Sube (o re-sube, si ya se había subido antes) el JPEG final de una foto a
// staging/. Ya no se llama en cada edición — se llama una sola vez por foto
// cuando el usuario confirma el Paso 1 (ver subirTodasLasFotos()).
async function subirFotoEditada(id) {
  const entry = files.get(id);
  if (!entry) return;
  entry.subiendo = true;
  entry.errorSubida = null;
  actualizarEstadoSubida(id);
  try {
    const blob = await exportarFotoBlob(id);
    if (!blob) throw new Error('No se pudo procesar la foto. Probá de nuevo.');
    // Si ya había una versión subida (de un "Continuar" anterior seguido de un
    // "Atrás" para seguir editando), la borramos después de subir la nueva.
    const keyPrevia = entry.r2Key;
    const nombreExport = entry.file.name.replace(/\.[^/.]+$/, '') + '.jpg';
    const qs = new URLSearchParams({ nombre: nombreExport, sesion: state.sesionSubida });
    const res = await fetch('/api/archivos?' + qs.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Error al subir la foto.');
    }
    const data = await res.json();
    const current = files.get(id);
    if (!current) return; // se borró mientras subía
    current.r2Key = data.key;
    current.subiendo = false;
    if (keyPrevia && keyPrevia !== data.key) {
      fetch('/api/archivos?key=' + encodeURIComponent(keyPrevia), { method: 'DELETE' }).catch(() => {});
    }
  } catch (err) {
    console.error('Error subiendo foto:', err);
    const current = files.get(id);
    if (!current) return;
    current.subiendo = false;
    current.errorSubida = err.message || 'No se pudo subir. Probá de nuevo.';
    throw err; // re-lanzamos para que el orquestador (subirTodasLasFotos) lleve la cuenta de errores
  } finally {
    actualizarEstadoSubida(id);
    updateNavState();
  }
}

// Cualquier cambio de encuadre/color invalida la última subida (si la había)
// y vuelve a marcar la foto como "pendiente" — no dispara red. La subida real
// ocurre recién al tocar "Continuar" (ver subirTodasLasFotos()).
function marcarPendienteDeSubir(id) {
  const entry = files.get(id);
  if (!entry) return;
  entry.r2Key = null;
  entry.errorSubida = null;
  entry.subiendo = false;
  actualizarEstadoSubida(id);
  updateNavState();
}

/* ---------- Overlay de subida ---------- */
const overlayEl = document.getElementById('uploadOverlay');
const overlayTitle = document.getElementById('uploadOverlayTitle');
const overlaySub = document.getElementById('uploadOverlaySub');
const overlayFill = document.getElementById('uploadOverlayFill');
const overlayHint = document.getElementById('uploadOverlayHint');
function abrirOverlay(total) {
  overlayEl.classList.remove('has-error');
  overlayEl.classList.add('is-active');
  overlayEl.setAttribute('aria-hidden', 'false');
  overlayHint.textContent = 'No cierres ni recargues esta pantalla';
  actualizarOverlay(0, total, '');
  // Evita que se cierre/recargue la pestaña sin querer a mitad de una subida
  // que puede tardar (fotos grandes, muchas fotos, equipo lento) — perder el
  // progreso acá obligaría a re-procesar todo desde cero.
  window.addEventListener('beforeunload', prevenirCierreDurantesubida);
}
function cerrarOverlay() {
  overlayEl.classList.remove('is-active', 'has-error');
  overlayEl.setAttribute('aria-hidden', 'true');
  window.removeEventListener('beforeunload', prevenirCierreDurantesubida);
}
function actualizarOverlay(hechas, total, nombreActual) {
  overlayTitle.textContent = `Subiendo fotos ${hechas} de ${total}`;
  overlaySub.textContent = nombreActual ? `Procesando "${truncarNombre(nombreActual, 28)}"` : 'Preparando…';
  overlayFill.style.width = total ? Math.round((hechas / total) * 100) + '%' : '0%';
}
function prevenirCierreDurantesubida(e) {
  e.preventDefault();
  e.returnValue = '';
}
// Sube en tandas de a `concurrencia` para no saturar el navegador procesando
// varios canvas pesados a la vez (lo que además haría que el contador de
// progreso salte de golpe en vez de avanzar de forma legible).
async function subirConProgreso(ids, concurrencia = 3) {
  const total = ids.length;
  let hechas = 0;
  let huboError = false;
  const cola = [...ids];
  actualizarOverlay(0, total, files.get(cola[0])?.file.name);
  async function worker() {
    while (cola.length) {
      const id = cola.shift();
      const entry = files.get(id);
      actualizarOverlay(hechas, total, entry ? entry.file.name : '');
      try {
        await subirFotoEditada(id);
      } catch {
        huboError = true;
      }
      hechas++;
      actualizarOverlay(hechas, total, cola.length ? files.get(cola[0])?.file.name : '');
    }
  }
  const workers = Array.from({ length: Math.min(concurrencia, total) }, worker);
  await Promise.all(workers);
  return !huboError;
}
// Se llama al tocar "Continuar" en el Paso 1. Sube todas las fotos que todavía
// no tengan r2Key (nuevas o editadas desde la última subida). Muestra el
// overlay de progreso mientras dura, y lo deja abierto con detalle de error
// si algo falló, para que el usuario decida cómo seguir sin perder de vista
// que quedó algo pendiente.
async function subirTodasLasFotos() {
  const pendientes = [...files.entries()].filter(([, entry]) => !entry.r2Key).map(([id]) => id);
  if (!pendientes.length) return true;
  abrirOverlay(pendientes.length);
  // El export de cada foto (drawImage + filtro por canvas) es trabajo
  // sincrónico que bloquea el hilo principal — sin este yield, el navegador
  // nunca llega a pintar el fade-in del overlay antes de que arranque ese
  // trabajo, y la pantalla se siente "colgada" un instante justo después de
  // tocar Continuar. Un doble rAF espera a que el frame ya se haya pintado.
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const ok = await subirConProgreso(pendientes);
  if (ok) {
    cerrarOverlay();
    return true;
  }
  const conError = [...files.values()].filter(e => e.errorSubida).length;
  overlayEl.classList.add('has-error');
  overlayTitle.textContent = conError === 1 ? 'Una foto no se pudo subir' : `${conError} fotos no se pudieron subir`;
  overlaySub.textContent = 'Revisá cuál es en la lista, o reintentá todo de nuevo.';
  overlayHint.textContent = '';
  window.removeEventListener('beforeunload', prevenirCierreDurantesubida);
  return false;
}
document.getElementById('btnOverlayRevisar').addEventListener('click', () => {
  cerrarOverlay();
  const [idConError] = [...files.entries()].find(([, e]) => e.errorSubida) || [];
  if (idConError) irAFoto(idConError);
});
document.getElementById('btnOverlayReintentar').addEventListener('click', async () => {
  const conError = [...files.entries()].filter(([, e]) => e.errorSubida).map(([id]) => id);
  if (!conError.length) { cerrarOverlay(); return; }
  overlayEl.classList.remove('has-error');
  overlayHint.textContent = 'No cierres ni recargues esta pantalla';
  window.addEventListener('beforeunload', prevenirCierreDurantesubida);
  const ok = await subirConProgreso(conError);
  if (ok) {
    cerrarOverlay();
    updateNavState();
    // El usuario ya había tocado "Continuar" antes de este reintento — si
    // ahora quedó todo subido y sigue en el Paso 1, completamos la acción
    // que había pedido en vez de dejarlo varado con todo listo pero quieto.
    if (state.step === 1 && stepValido(1)) goToStep(2);
  } else {
    const restantes = [...files.values()].filter(e => e.errorSubida).length;
    overlayEl.classList.add('has-error');
    overlayTitle.textContent = restantes === 1 ? 'Una foto no se pudo subir' : `${restantes} fotos no se pudieron subir`;
    overlaySub.textContent = 'Revisá cuál es en la lista, o reintentá todo de nuevo.';
    overlayHint.textContent = '';
    window.removeEventListener('beforeunload', prevenirCierreDurantesubida);
  }
});
// Refleja el estado de subida de una foto tanto en su miniatura del
// filmstrip (badge) como, si es la foto que se está mostrando en ese
// momento, en el aviso de error debajo del editor.
function actualizarEstadoSubida(id) {
  const entry = files.get(id);
  if (!entry) return;
  if (peEls.filmstrip) {
    const ids = ordenFotos();
    const idx = ids.indexOf(id);
    const thumb = peEls.filmstrip.querySelectorAll('.pe-thumb')[idx];
    if (thumb) {
      const statusEl = thumb.querySelector('.pe-thumb-status');
      if (statusEl) statusEl.remove();
      let html = '';
      if (entry.subiendo) html = '<span class="pe-thumb-status is-pending">⟳</span>';
      else if (entry.errorSubida) html = '<span class="pe-thumb-status is-error">!</span>';
      if (html) thumb.insertAdjacentHTML('beforeend', html);
    }
  }
  const alertEl = document.getElementById('rejectedAlertEditor');
  if (alertEl && id === state.activePhotoId) {
    if (entry.errorSubida) {
      alertEl.textContent = entry.errorSubida;
      alertEl.style.display = 'flex';
    } else {
      alertEl.style.display = 'none';
    }
  }
}

/* =========================================================
   EDITOR FULL-SIZE — una foto a la vez, tipo editor de WhatsApp.
   renderEditor() dibuja/actualiza todo el bloque (barra de iconos, foto
   grande, zoom, specs, filmstrip) en función de state.activePhotoId.
   ========================================================= */
// Refs de nodos que no cambian (se resuelven una sola vez).
const peEls = {
  toolbar: null, img: null, container: null, movable: null,
  zoom: null, tamano: null, copias: null, price: null, cropLabelVal: null, filmstrip: null,
  adjustPanel: null, zoomPanel: null, tamanoPanel: null, copiasPanel: null,
  brightness: null, contrast: null, saturate: null,
  bynBtn: null, removeBtn: null, stage: null,
  applyAllRow: null, applyAllCheck: null, applyAllConfirm: null,
};
function resolvePeEls() {
  peEls.toolbar = document.getElementById('peToolbar');
  peEls.img = document.getElementById('peImg');
  peEls.container = document.getElementById('peCropContainer');
  peEls.movable = document.getElementById('peImageMovable');
  peEls.zoom = document.getElementById('peZoom');
  peEls.tamano = document.getElementById('peTamano');
  peEls.copias = document.getElementById('peCopias');
  peEls.price = document.getElementById('pePrice');
  peEls.cropLabelVal = document.getElementById('peCropLabelVal');
  peEls.filmstrip = document.getElementById('peFilmstrip');
  peEls.adjustPanel = document.getElementById('peAdjustPanel');
  peEls.zoomPanel = document.getElementById('peZoomPanel');
  peEls.tamanoPanel = document.getElementById('peTamanoPanel');
  peEls.copiasPanel = document.getElementById('peCopiasPanel');
  peEls.brightness = document.getElementById('peBrightness');
  peEls.contrast = document.getElementById('peContrast');
  peEls.saturate = document.getElementById('peSaturate');
  peEls.bynBtn = document.getElementById('peBynBtn');
  peEls.removeBtn = document.getElementById('peRemoveBtn');
  peEls.stage = document.getElementById('peStage');
  peEls.applyAllRow = document.getElementById('peApplyAllRow');
  peEls.applyAllCheck = document.getElementById('peApplyAllCheck');
  peEls.applyAllConfirm = document.getElementById('peApplyAllConfirm');
}
function ordenFotos() {
  return [...files.keys()];
}
function activeEntry() {
  return files.get(state.activePhotoId);
}
// Recalcula el layout del stage (marco + imagen) para la foto activa y
// vuelve a pintar el <img> visible. Se llama en resize, cambio de foto,
// cambio de tamaño/rotación, zoom y arrastre.
function actualizarStage() {
  const entry = activeEntry();
  if (!entry || !peEls.stage) return;
  const availW = peEls.stage.clientWidth - 20;
  const availH = peEls.stage.clientHeight - 20;
  if (availW <= 0 || availH <= 0) return;
  const targetRatio = targetRatioDe(entry);
  let frameW, frameH;
  if (targetRatio > (availW / availH)) { frameW = availW; frameH = availW / targetRatio; }
  else { frameH = availH; frameW = availH * targetRatio; }
  peEls.container.style.width = `${frameW}px`;
  peEls.container.style.height = `${frameH}px`;
  const natW = peEls.img.naturalWidth, natH = peEls.img.naturalHeight;
  if (!natW) return;
  const { baseW, baseH, maxPanX, maxPanY, panX, panY } = geometriaEncuadre(entry, frameW, frameH, natW, natH);
  // Clampeamos la fracción guardada (por si cambió el tamaño/rotación y el
  // pan anterior ya no entra en el nuevo margen disponible).
  const st = entry.editState;
  if (maxPanX === 0) st.panFracX = 0; else st.panFracX = Math.max(-1, Math.min(1, panX / maxPanX));
  if (maxPanY === 0) st.panFracY = 0; else st.panFracY = Math.max(-1, Math.min(1, panY / maxPanY));
  const flip = st.flipH ? -1 : 1;
  peEls.movable.style.width = `${baseW}px`;
  peEls.movable.style.height = `${baseH}px`;
  peEls.movable.style.transform =
    `translate(calc(-50% + ${panX}px), calc(-50% + ${panY}px)) scale(${st.scale * flip}, ${st.scale})`;
  peEls.img.style.filter = construirFiltroCss(st);
}
function actualizarSpecsRow() {
  const entry = activeEntry();
  if (!entry) return;
  peEls.tamano.querySelectorAll('button').forEach(b => {
    b.classList.toggle('is-on', b.dataset.value === entry.settings.tamano);
  });
  peEls.copias.value = entry.settings.copias;
  const calc = calcularFoto(entry);
  peEls.price.textContent = money(calc.total);
  const producto = productoPorCodigo(entry.settings.tamano);
  peEls.cropLabelVal.textContent = producto ? labelTamano(producto) : entry.settings.tamano;
  peEls.zoom.value = entry.editState.scale;
  peEls.brightness.value = entry.editState.brightness;
  peEls.contrast.value = entry.editState.contrast;
  peEls.saturate.value = entry.editState.saturate;
  peEls.saturate.disabled = entry.editState.byn;
  peEls.bynBtn.classList.toggle('is-on', entry.editState.byn);
}
function renderFilmstrip() {
  const ids = ordenFotos();
  peEls.filmstrip.innerHTML = '';
  ids.forEach(id => {
    const entry = files.get(id);
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'pe-thumb' + (id === state.activePhotoId ? ' is-active' : '');
    let statusHtml = '';
    if (entry.subiendo) statusHtml = '<span class="pe-thumb-status is-pending">⟳</span>';
    else if (entry.errorSubida) statusHtml = '<span class="pe-thumb-status is-error">!</span>';
    thumb.innerHTML = `<img src="${entry.thumbSmallUrl || entry.thumbUrl}" alt="">${statusHtml}`;
    thumb.addEventListener('click', () => irAFoto(id));
    peEls.filmstrip.appendChild(thumb);
  });
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'pe-thumb-add';
  addBtn.title = 'Agregar más fotos';
  addBtn.textContent = '+';
  addBtn.addEventListener('click', () => document.getElementById('fileInputMore').click());
  peEls.filmstrip.appendChild(addBtn);
  const activeThumb = peEls.filmstrip.querySelector('.pe-thumb.is-active');
  if (activeThumb) activeThumb.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
}
function irAFoto(id) {
  if (!files.has(id)) return;
  state.activePhotoId = id;
  cerrarTodosLosDropdowns();
  renderEditor();
}
// Punto de entrada: (re)dibuja todo el editor para la foto activa. Se llama
// al agregar/quitar fotos, cambiar de foto, o tras cualquier edición.
function renderEditor() {
  if (!peEls.toolbar) resolvePeEls();
  const entry = activeEntry();
  if (!entry) return;
  peEls.img.src = entry.thumbUrl;
  const pintar = () => { actualizarStage(); };
  if (peEls.img.complete && peEls.img.naturalWidth) pintar();
  peEls.img.onload = pintar;
  actualizarSpecsRow();
  renderFilmstrip();
  renderTamanoOptionsInto(peEls.tamano, entry.settings.tamano);
  updateNavState();
}
function renderTamanoOptionsInto(container, selectedCodigo) {
  container.innerHTML = state.productos.map(p =>
    `<button type="button" data-value="${p.codigo}" class="${p.codigo === selectedCodigo ? 'is-on' : ''}">${labelTamano(p)}</button>`
  ).join('');
}

/* ---------- interacción: arrastre del encuadre (mouse + touch) ---------- */
(function initStageDrag() {
  let isDown = false, sX, sY, iFracX, iFracY, frameW, frameH, maxPanX, maxPanY;
  function onDown(x, y) {
    const entry = activeEntry();
    if (!entry) return;
    isDown = true; sX = x; sY = y;
    iFracX = entry.editState.panFracX; iFracY = entry.editState.panFracY;
    frameW = peEls.container.clientWidth; frameH = peEls.container.clientHeight;
    const natW = peEls.img.naturalWidth, natH = peEls.img.naturalHeight;
    const g = geometriaEncuadre(entry, frameW, frameH, natW, natH);
    maxPanX = g.maxPanX; maxPanY = g.maxPanY;
  }
  function onMove(x, y) {
    if (!isDown) return;
    const entry = activeEntry();
    if (!entry) return;
    const dx = x - sX, dy = y - sY;
    const flip = entry.editState.flipH ? -1 : 1;
    entry.editState.panFracX = maxPanX ? Math.max(-1, Math.min(1, iFracX + (dx * flip) / maxPanX)) : 0;
    entry.editState.panFracY = maxPanY ? Math.max(-1, Math.min(1, iFracY + dy / maxPanY)) : 0;
    actualizarStage();
  }
  function onUp() {
    if (!isDown) return;
    isDown = false;
    if (state.activePhotoId) marcarPendienteDeSubir(state.activePhotoId);
  }
  document.getElementById('peCropContainer').addEventListener('mousedown', e => onDown(e.clientX, e.clientY));
  window.addEventListener('mousemove', e => onMove(e.clientX, e.clientY));
  window.addEventListener('mouseup', onUp);
  // ---------- gestos táctiles: un dedo arrastra, dos dedos hacen zoom (pellizco) ----------
  let isPinching = false, pinchStartDist = 0, pinchStartScale = 1;
  function distanciaEntreDedos(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  }
  document.getElementById('peCropContainer').addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      isPinching = false;
      onDown(e.touches[0].clientX, e.touches[0].clientY);
    } else if (e.touches.length === 2) {
      isDown = false; // dos dedos: dejamos de considerar esto un arrastre de un dedo
      const entry = activeEntry();
      if (!entry) return;
      isPinching = true;
      pinchStartDist = distanciaEntreDedos(e.touches);
      pinchStartScale = entry.editState.scale;
    }
  }, { passive: false });
  window.addEventListener('touchmove', e => {
    if (isPinching && e.touches.length === 2) {
      e.preventDefault();
      const entry = activeEntry();
      if (!entry || !pinchStartDist) return;
      const distActual = distanciaEntreDedos(e.touches);
      const factor = distActual / pinchStartDist;
      const nuevaEscala = Math.max(1, Math.min(3, pinchStartScale * factor));
      entry.editState.scale = nuevaEscala;
      peEls.zoom.value = nuevaEscala;
      actualizarStage();
    } else if (isDown && e.touches.length === 1) {
      e.preventDefault();
      onMove(e.touches[0].clientX, e.touches[0].clientY);
    }
  }, { passive: false });
  window.addEventListener('touchend', e => {
    if (isPinching && e.touches.length < 2) {
      isPinching = false;
      if (state.activePhotoId) marcarPendienteDeSubir(state.activePhotoId);
    }
    onUp();
  });
  new ResizeObserver(() => actualizarStage()).observe(document.getElementById('peStage'));
})();

/* ---------- barra de iconos ---------- */
// Los 4 paneles flotantes (ajustes, zoom, tamaño, copias) se abren de a
// uno — abrir uno cierra cualquier otro que estuviera abierto.
function togglePeDropdown(nombre) {
  const panel = { adjust: peEls.adjustPanel, zoom: peEls.zoomPanel, tamano: peEls.tamanoPanel, copias: peEls.copiasPanel }[nombre];
  if (!panel) return;
  const yaAbierto = panel.classList.contains('is-open');
  cerrarTodosLosDropdowns();
  if (!yaAbierto) panel.classList.add('is-open');
}
function cerrarTodosLosDropdowns() {
  [peEls.adjustPanel, peEls.zoomPanel, peEls.tamanoPanel, peEls.copiasPanel].forEach(p => p && p.classList.remove('is-open'));
  // El check de "aplicar a todas" no debería quedar marcado de una vista a
  // otra — cada vez que el panel se cierra, arranca limpio la próxima vez.
  if (peEls.applyAllCheck) peEls.applyAllCheck.checked = false;
  if (peEls.applyAllRow) peEls.applyAllRow.classList.remove('is-checked');
}
document.getElementById('peToolbar').addEventListener('click', e => {
  const btn = e.target.closest('.pe-icon-btn');
  if (!btn) return;
  const entry = activeEntry();
  if (!entry) return;
  const action = btn.dataset.action;
  if (action === 'rotate') {
    entry.editState.rotated = !entry.editState.rotated;
    actualizarStage();
    marcarPendienteDeSubir(state.activePhotoId);
  } else if (action === 'flip-h') {
    entry.editState.flipH = !entry.editState.flipH;
    actualizarStage();
    marcarPendienteDeSubir(state.activePhotoId);
  } else if (action === 'byn') {
    entry.editState.byn = !entry.editState.byn;
    peEls.saturate.disabled = entry.editState.byn;
    peEls.bynBtn.classList.toggle('is-on', entry.editState.byn);
    actualizarStage();
    marcarPendienteDeSubir(state.activePhotoId);
  } else if (action === 'adjust' || action === 'zoom' || action === 'tamano' || action === 'copias') {
    togglePeDropdown(action);
  }
});
// Tocar la foto (fuera de un arrastre) cierra cualquier panel abierto —
// el usuario está claramente volviendo a mirar/editar el encuadre.
document.getElementById('peCropContainer').addEventListener('pointerdown', () => cerrarTodosLosDropdowns());
document.getElementById('peRemoveBtn').addEventListener('click', () => {
  const id = state.activePhotoId;
  const entry = files.get(id);
  if (!entry) return;
  if (entry.thumbUrl) URL.revokeObjectURL(entry.thumbUrl);
  if (entry.thumbSmallUrl) URL.revokeObjectURL(entry.thumbSmallUrl);
  if (entry.r2Key) fetch('/api/archivos?key=' + encodeURIComponent(entry.r2Key), { method: 'DELETE' }).catch(() => {});
  files.delete(id);
  if (files.size === 0) {
    setModoEditorFotos(false);
    state.activePhotoId = null;
  } else {
    const ids = ordenFotos();
    state.activePhotoId = ids[0];
    cerrarTodosLosDropdowns();
    renderEditor();
  }
  updateNavState();
});
/* ---------- zoom ---------- */
document.getElementById('peZoom').addEventListener('input', e => {
  const entry = activeEntry();
  if (!entry) return;
  entry.editState.scale = parseFloat(e.target.value);
  actualizarStage();
  marcarPendienteDeSubir(state.activePhotoId);
});
document.querySelector('.pe-zoom-row [data-action="zoom-in"]').addEventListener('click', () => {
  const entry = activeEntry();
  if (!entry) return;
  entry.editState.scale = Math.min(3, entry.editState.scale + 0.1);
  peEls.zoom.value = entry.editState.scale;
  actualizarStage();
  marcarPendienteDeSubir(state.activePhotoId);
});
document.querySelector('.pe-zoom-row [data-action="zoom-out"]').addEventListener('click', () => {
  const entry = activeEntry();
  if (!entry) return;
  entry.editState.scale = Math.max(1, entry.editState.scale - 0.1);
  peEls.zoom.value = entry.editState.scale;
  actualizarStage();
  marcarPendienteDeSubir(state.activePhotoId);
});
/* ---------- panel de ajustes finos ---------- */
['peBrightness', 'peContrast', 'peSaturate'].forEach(elId => {
  document.getElementById(elId).addEventListener('input', e => {
    const entry = activeEntry();
    if (!entry) return;
    const key = elId === 'peBrightness' ? 'brightness' : elId === 'peContrast' ? 'contrast' : 'saturate';
    entry.editState[key] = parseFloat(e.target.value);
    peEls.img.style.filter = construirFiltroCss(entry.editState);
    marcarPendienteDeSubir(state.activePhotoId);
  });
});
/* ---------- tamaño / copias de la foto activa ---------- */
document.getElementById('peTamano').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const entry = activeEntry();
  if (!entry) return;
  entry.settings.tamano = btn.dataset.value;
  entry.editState.scale = 1; entry.editState.panFracX = 0; entry.editState.panFracY = 0;
  actualizarStage();
  actualizarSpecsRow();
  renderFilmstrip();
  marcarPendienteDeSubir(state.activePhotoId);
});
document.getElementById('peApplyAllCheck').addEventListener('change', e => {
  peEls.applyAllRow.classList.toggle('is-checked', e.target.checked);
});
document.getElementById('peApplyAllConfirm').addEventListener('click', () => {
  const activo = peEls.tamano.querySelector('button.is-on');
  if (!activo) return;
  const tamano = activo.dataset.value;
  files.forEach(entry => {
    entry.settings.tamano = tamano;
    // El encuadre depende de la relación de aspecto del tamaño — al cambiar
    // el tamaño de una foto que no es la activa, reseteamos su zoom/paneo
    // igual que se hace con la foto activa en el cambio individual de arriba.
    entry.editState.scale = 1; entry.editState.panFracX = 0; entry.editState.panFracY = 0;
    entry.r2Key = null; entry.errorSubida = null; entry.subiendo = false; // vuelven a "pendiente" para todas
  });
  actualizarStage();
  actualizarSpecsRow();
  renderFilmstrip();
  cerrarTodosLosDropdowns();
  updateNavState();
});
document.getElementById('peCopias').addEventListener('input', e => {
  const entry = activeEntry();
  if (!entry) return;
  entry.settings.copias = Math.max(1, parseInt(e.target.value, 10) || 1);
  actualizarSpecsRow();
  updateNavState();
});
function ajustarCopias(delta) {
  const entry = activeEntry();
  if (!entry) return;
  entry.settings.copias = Math.max(1, entry.settings.copias + delta);
  actualizarSpecsRow(); // refresca el valor mostrado en el input
  updateNavState();
}
document.querySelector('.pe-stepper [data-action="copias-out"]').addEventListener('click', () => ajustarCopias(-1));
document.querySelector('.pe-stepper [data-action="copias-in"]').addEventListener('click', () => ajustarCopias(1));

/* Carga por dropzone + input "agregar más" */
const dropzone = document.getElementById('dropzone');
document.getElementById('fileInput').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
document.getElementById('fileInputMore').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
['dragover', 'dragleave', 'drop'].forEach(evt => {
  dropzone.addEventListener(evt, e => {
    e.preventDefault();
    dropzone.classList.toggle('is-active', evt === 'dragover');
    if (evt === 'drop') addFiles(e.dataTransfer.files);
  });
});
const dropzoneMore = document.getElementById('dropzoneMore');
['dragover', 'dragleave', 'drop'].forEach(evt => {
  dropzoneMore.addEventListener(evt, e => {
    e.preventDefault();
    dropzoneMore.classList.toggle('is-active', evt === 'dragover');
    if (evt === 'drop') addFiles(e.dataTransfer.files);
  });
});

/* =========================================================
   PASO 3 — datos del cliente (antes Paso 4)
   ========================================================= */

// DNI -> Consumidor Final (Factura B) / CUIT -> Responsable Inscripto
// (Factura A). Sólo informativo en el frontend — ver la misma nota en
// impresion-rapida/app.js (no hay integración de facturación/AFIP real
// todavía).
function letraFactura(docTipo) { return docTipo === 'cuit' ? 'A' : 'B'; }
function descripcionFactura(docTipo) {
  return docTipo === 'cuit' ? 'Responsable Inscripto' : 'Consumidor Final';
}
function actualizarHintFactura() {
  const docTipo = document.getElementById('cDocTipo').value;
  document.getElementById('facturaHint').textContent =
    `Se emitirá Factura ${letraFactura(docTipo)} (${descripcionFactura(docTipo)})`;
}
document.getElementById('cDocTipo').addEventListener('change', actualizarHintFactura);

function prefillCliente() {
  if (!state.cliente) return;
  const c = state.cliente;
  document.getElementById('cNombre').value = c.nombre || '';
  document.getElementById('cApellido').value = c.apellido || '';
  document.getElementById('cDocTipo').value = c.documento_tipo || 'dni';
  document.getElementById('cDocNumero').value = c.documento_numero || '';
  document.getElementById('cEmail').value = c.email || '';
  document.getElementById('cCelular').value = c.celular || '';
  actualizarHintFactura();
  updateNavState(); // el prefill no dispara "input" — hay que revalidar el botón a mano
}
document.getElementById('panel-3').addEventListener('input', updateNavState);

function readClienteForm() {
  return {
    nombre: document.getElementById('cNombre').value.trim(),
    apellido: document.getElementById('cApellido').value.trim(),
    documento_tipo: document.getElementById('cDocTipo').value,
    documento_numero: document.getElementById('cDocNumero').value.trim(),
    email: document.getElementById('cEmail').value.trim(),
    celular: document.getElementById('cCelular').value.trim(),
  };
}
const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function clienteFormValido() {
  const c = readClienteForm();
  if (!c.nombre || !c.apellido) return false;
  const soloDigitos = c.documento_numero.replace(/\D/g, '');
  const docValido = c.documento_tipo === 'cuit'
    ? soloDigitos.length === 11
    : soloDigitos.length >= 7 && soloDigitos.length <= 8;
  if (!docValido) return false;
  if (!REGEX_EMAIL.test(c.email)) return false;
  const celularDigitos = c.celular.replace(/\D/g, '');
  if (celularDigitos.length < 8) return false;
  return true;
}

// Caso C (cliente logueado con perfil_fiscal ya cargado): mostramos un
// resumen colapsado con "Editar" en vez de un formulario vacío — mismo
// patrón que impresion-rapida/app.js.
function actualizarVistaDatos() {
  const perfil = state.miPerfil && state.miPerfil.perfil;
  const colapsado = document.getElementById('datosColapsados');
  const formWrap = document.getElementById('datosFormWrap');

  if (perfil && !state.datosEditadosAMano) {
    const docTipo = perfil.documento_tipo || 'dni';
    document.getElementById('cNombre').value = perfil.nombre || '';
    document.getElementById('cApellido').value = perfil.apellido || '';
    document.getElementById('cDocTipo').value = docTipo;
    document.getElementById('cDocNumero').value = perfil.documento_numero || '';
    document.getElementById('cEmail').value = perfil.email_contacto || '';
    document.getElementById('cCelular').value = perfil.celular || '';
    actualizarHintFactura();
    document.getElementById('datosResumenNombre').textContent = `${perfil.nombre} ${perfil.apellido}`;
    document.getElementById('datosResumenDoc').textContent =
      `Factura ${letraFactura(docTipo)} · ${docTipo.toUpperCase()} ${perfil.documento_numero || ''}`;
    colapsado.hidden = false;
    formWrap.hidden = true;
  } else {
    colapsado.hidden = true;
    formWrap.hidden = false;
    actualizarHintFactura();
  }
  updateNavState();
}
document.getElementById('btnEditarDatos').addEventListener('click', () => {
  state.datosEditadosAMano = true;
  document.getElementById('datosColapsados').hidden = true;
  document.getElementById('datosFormWrap').hidden = false;
});

// Caso B (invitado a mitad de camino): CTA no bloqueante para crear cuenta.
async function actualizarVisibilidadCtaCuenta() {
  const cta = document.getElementById('ctaCrearCuenta');
  if (!cta) return;
  const sesion = window.AuthClient ? await window.AuthClient.getSession() : null;
  const esInvitado = !sesion || !sesion.user || sesion.user.isAnonymous;
  cta.hidden = !esInvitado;
}
document.getElementById('btnCtaCrearCuenta').addEventListener('click', () => {
  if (window.AuthUI) window.AuthUI.open('signup');
});
window.addEventListener('authchange', () => {
  actualizarVisibilidadCtaCuenta();
});

/* =========================================================
   PASO 4 — resumen y pago (antes Paso 5)
   ========================================================= */
async function renderResumenFinal() {
  const body = document.getElementById('finalBody');
  body.innerHTML = '';
  let unidadesTotal = 0;
  const cantidades = copiasPorTamano();
  files.forEach(entry => {
    const calc = calcularFoto(entry, cantidades);
    unidadesTotal += calc.copias;
    const p = productoPorCodigo(entry.settings.tamano);
    const row = document.createElement('div');
    row.className = 'receipt-row';
    row.innerHTML = `
      <div>
        <div class="name" title="${entry.file.name}">${truncarNombre(entry.file.name, 20)}</div>
        <div class="spec">${labelTamano(p || { codigo: entry.settings.tamano, descripcion: '' })} · ${calc.copias} ${calc.copias === 1 ? 'copia' : 'copias'}${entry.editState.byn ? ' · Blanco y negro' : ''}</div>
      </div>
      <div class="val">${money(calc.total)}</div>`;
    body.appendChild(row);
  });
  document.getElementById('finalCount').textContent = files.size + (files.size === 1 ? ' foto' : ' fotos');
  const subtotalFotos = calcularTotalPedido();
  document.getElementById('finalTotal').textContent = money(subtotalFotos); // valor provisorio mientras llega el envío

  const resultadoEntrega = entrega.getResultado();
  if (!resultadoEntrega) return; // no debería pasar (stepValido ya lo exigió), defensivo nomás
  try {
    const qs = new URLSearchParams({ zona_id: resultadoEntrega.zona.id, categoria: CATEGORIA, carillas: unidadesTotal });
    const envio = await apiGet('/api/envio?' + qs.toString());
    const rowEnvio = document.createElement('div');
    rowEnvio.className = 'receipt-row';
    const etiquetaEnvio = envio.con_envio
      ? `Envío a ${resultadoEntrega.zona.nombre}${envio.descuento_porcentaje ? ` (−${envio.descuento_porcentaje}% por volumen)` : ''}`
      : 'Retiro en local';
    rowEnvio.innerHTML = `<div><div class="name">${etiquetaEnvio}</div></div><div class="val">${money(envio.costo_envio)}</div>`;
    body.appendChild(rowEnvio);
    document.getElementById('finalTotal').textContent = money(subtotalFotos + envio.costo_envio);
    envioCache.set(claveEnvio(resultadoEntrega.zona), envio); // la barra inferior usa este mismo valor
    updateNavState();
  } catch (err) {
    console.error('No se pudo calcular el envío:', err);
  }
}

function armarPayloadTrabajo(resultadoEntrega, medioPago) {
  return {
    categoria: CATEGORIA,
    medio_pago: medioPago, // 'mercadopago' | 'transferencia' — el servidor lo usa para el mail de "pedido recibido"
    cliente: readClienteForm(),
    zona_id: resultadoEntrega.zona.id,
    turno_entrega_id: resultadoEntrega.turno.turno_entrega_id,
    fecha_entrega: resultadoEntrega.fecha,
    direccion_entrega: resultadoEntrega.direccion,
    // Carpeta de subida de este pedido (subidas/{sesionSubida}/...): el servidor la usa para validar
    // que los archivos son de esta carga y para no duplicar el pedido si se reintenta el envío.
    sesion_subida: state.sesionSubida,
    archivos: [...files.values()].map(entry => ({
      nombre: entry.file.name,
      copias: entry.settings.copias,
      primario: entry.settings.tamano,
      acabado: 'suelto',
      r2_key: entry.r2Key,
    })),
  };
}

document.getElementById('btnPagar').addEventListener('click', async () => {
  const btn = document.getElementById('btnPagar');
  const errEl = document.getElementById('payError');
  errEl.style.display = 'none';
  if (window.AuthClient) window.AuthClient.setCargando(btn, true, 'Generando checkout…');
  else { btn.disabled = true; btn.textContent = 'Generando checkout…'; } // fallback si auth-client.js no cargó
  try {
    const resultadoEntrega = entrega.getResultado();
    if (!resultadoEntrega) throw new Error('Falta terminar de elegir la entrega.');
    const payload = armarPayloadTrabajo(resultadoEntrega, 'mercadopago');
    const { trabajo_id } = await apiPost('/api/trabajos', payload);
    const { init_point } = await apiPost('/api/checkout', { trabajo_id });
    localStorage.setItem(LS_CLIENTE, JSON.stringify(payload.cliente));
    if (!resultadoEntrega.zona.es_retiro) localStorage.setItem(LS_DIRECCION, payload.direccion_entrega);
    state.trabajoIdPago = trabajo_id;

    const esDesktop = window.innerWidth > 640;
    document.getElementById('payQrBlock').style.display = esDesktop ? 'block' : 'none';
    if (esDesktop) {
      document.getElementById('payQr').src =
        'https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=' + encodeURIComponent(init_point);
    }
    document.getElementById('payLink').href = init_point;
    document.getElementById('payLaunch').style.display = 'block';
    btn.style.display = 'none';
    // El pedido y el checkout ya existen del lado del servidor — volver
    // "atrás" a editar pasos previos ya no tiene sentido en este punto.
    state.checkoutConfirmado = true;
    updateNavState();
    iniciarPollingPago(trabajo_id);
  } catch (err) {
    console.error(err);
    errEl.textContent = err.message || 'No pudimos generar el checkout. Intentá de nuevo en unos segundos.';
    errEl.style.display = 'flex';
    if (window.AuthClient) window.AuthClient.setCargando(btn, false);
    else { btn.disabled = false; btn.textContent = 'Ir a pagar con Mercado Pago →'; }
  }
});

/* ---------- Transferencia (Fase 3) ---------- */
let comprobanteSeleccionado = null;

document.querySelectorAll('#medioPagoToggle button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#medioPagoToggle button').forEach((b) => b.classList.toggle('is-on', b === btn));
    const esTransferencia = btn.dataset.medio === 'transferencia';
    document.getElementById('bloqueMercadoPago').hidden = esTransferencia;
    document.getElementById('bloqueTransferencia').hidden = !esTransferencia;
  });
});

document.getElementById('transComprobanteInput').addEventListener('change', (e) => {
  comprobanteSeleccionado = e.target.files[0] || null;
  const label = document.getElementById('transDropzoneLabel');
  label.textContent = comprobanteSeleccionado
    ? `Seleccionado: ${comprobanteSeleccionado.name}`
    : 'Subir comprobante (opcional ahora, lo podés hacer después desde "Mis pedidos")';
});

document.getElementById('btnConfirmarTransferencia').addEventListener('click', async () => {
  const btn = document.getElementById('btnConfirmarTransferencia');
  const errEl = document.getElementById('transError');
  errEl.style.display = 'none';
  if (window.AuthClient) window.AuthClient.setCargando(btn, true, 'Confirmando pedido…');
  else { btn.disabled = true; btn.textContent = 'Confirmando pedido…'; }
  try {
    const resultadoEntrega = entrega.getResultado();
    if (!resultadoEntrega) throw new Error('Falta terminar de elegir la entrega.');
    const payload = armarPayloadTrabajo(resultadoEntrega, 'transferencia');
    const { trabajo_id } = await apiPost('/api/trabajos', payload);
    await apiPost('/api/pago-transferencia', { trabajo_id });

    if (comprobanteSeleccionado) {
      const qs = new URLSearchParams({ trabajo_id, nombre: comprobanteSeleccionado.name });
      const res = await fetch('/api/comprobante?' + qs.toString(), {
        method: 'POST',
        headers: { 'Content-Type': comprobanteSeleccionado.type || 'application/octet-stream' },
        body: comprobanteSeleccionado,
      });
      if (!res.ok) {
        console.error('No se pudo subir el comprobante en el momento — queda pendiente en Mis pedidos.');
      }
    }

    localStorage.setItem(LS_CLIENTE, JSON.stringify(payload.cliente));
    if (!resultadoEntrega.zona.es_retiro) localStorage.setItem(LS_DIRECCION, payload.direccion_entrega);

    window.location.href = window.location.origin + window.location.pathname
      + '?estado=pendiente&trabajo=' + trabajo_id;
  } catch (err) {
    console.error(err);
    errEl.textContent = err.message || 'No pudimos confirmar el pedido. Intentá de nuevo.';
    errEl.style.display = 'flex';
    if (window.AuthClient) window.AuthClient.setCargando(btn, false);
    else { btn.disabled = false; btn.textContent = 'Confirmar pedido →'; }
  }
});

/* =========================================================
   NAVEGACIÓN DEL WIZARD (4 pasos: Fotos, Entrega, Datos, Pago)
   ========================================================= */
function stepValido(n) {
  switch (n) {
    case 1: return files.size > 0 && [...files.values()].every(e => !e.subiendo && !e.errorSubida);
    case 2: return entrega.esValido();
    case 3: return clienteFormValido();
    default: return true;
  }
}
function updateStepline() {
  document.querySelectorAll('.stepline .tick').forEach(tick => {
    const n = parseInt(tick.dataset.step, 10);
    tick.classList.toggle('is-active', n === state.step);
    tick.classList.toggle('is-done', n < state.step);
  });
}
/* =========================================================
   TOTAL DE LA BARRA INFERIOR = fotos + envío
   El costo de envío no se calcula en el cliente: lo da /api/envio (precio fijo por zona con descuento
   por volumen según el total de copias). Se guarda por zona + cantidad para no pedirlo en cada repintado;
   el resumen del Paso 4 lo vuelve a pedir y actualiza este mismo valor, así la barra y el resumen coinciden.
   ========================================================= */
const envioCache = new Map();       // 'zonaId|cantidad' -> respuesta de /api/envio (o { fallo: true })
const envioEnCurso = new Set();

function cantidadParaEnvio() {
  let total = 0;
  files.forEach(entry => { total += copiasDe(entry); });
  return total;
}
function claveEnvio(zona) { return zona.id + '|' + cantidadParaEnvio(); }

// Costo de envío ya conocido de la zona elegida. Devuelve 0 en el Paso 1, mientras no haya zona elegida o
// mientras llega la respuesta; cuando llega, se repinta la barra.
function envioParaBarra() {
  if (state.step < 2) return 0;
  // Con entrega.getZona() el envío se suma apenas se elige la zona (aunque falte turno o dirección);
  // con un entrega.js viejo (sin getZona) se espera a que la entrega esté completa.
  const zona = typeof entrega.getZona === 'function' ? entrega.getZona() : ((entrega.getResultado() || {}).zona);
  if (!zona) return 0;
  const clave = claveEnvio(zona);
  const e = envioCache.get(clave);
  if (e) return e.fallo ? 0 : (Number(e.costo_envio) || 0);
  pedirEnvioParaBarra(zona, clave);
  return 0;
}
async function pedirEnvioParaBarra(zona, clave) {
  if (envioEnCurso.has(clave)) return;
  envioEnCurso.add(clave);
  try {
    const qs = new URLSearchParams({ zona_id: zona.id, categoria: CATEGORIA, carillas: cantidadParaEnvio() });
    envioCache.set(clave, await apiGet('/api/envio?' + qs.toString()));
  } catch (err) {
    console.error('No se pudo calcular el envío para la barra de total:', err);
    envioCache.set(clave, { fallo: true }); // sin reintento en bucle; se reintenta si cambia la zona o la cantidad
  } finally {
    envioEnCurso.delete(clave);
  }
  updateNavState();
}

function updateNavState() {
  document.getElementById('btnBack').style.visibility = (state.step === 1 || state.checkoutConfirmado) ? 'hidden' : 'visible';
  const btnNext = document.getElementById('btnNext');
  const isLast = state.step === 4;
  btnNext.style.display = isLast ? 'none' : 'inline-flex';
  btnNext.disabled = !stepValido(state.step);
  // "OK" reemplaza a la flecha únicamente dentro del editor de fotos (Paso 1
  // con fotos cargadas) — se controla acá explícitamente en vez de dejarlo
  // solo en manos de la cascada CSS (body.is-photo-editor), para blindar
  // contra cualquier desajuste de orden/timing con setModoEditorFotos().
  const enEditorDeFotos = state.step === 1 && files.size > 0;
  const navArrow = btnNext.querySelector('.nav-arrow');
  const navOk = btnNext.querySelector('.nav-ok');
  if (navArrow) navArrow.style.display = enEditorDeFotos ? 'none' : '';
  if (navOk) navOk.style.display = enEditorDeFotos ? 'inline-flex' : 'none';
  // Atrás/Continuar quedan solo con la flecha (sin texto) en el editor de
  // fotos y también en los Pasos 2 (Entrega) y 3 (Datos) — el resto de los
  // pasos conserva el texto completo.
  const soloFlecha = enEditorDeFotos || state.step === 2 || state.step === 3;
  document.querySelectorAll('.wizard-nav .nav-label').forEach(el => {
    el.style.display = soloFlecha ? 'none' : '';
  });
  const peek = document.getElementById('pricePeek');
  if (files.size > 0) {
    peek.innerHTML = '<span class="amt">' + money(calcularTotalPedido() + envioParaBarra()) + '</span>';
  } else {
    peek.textContent = '';
  }
  actualizarAvisoEscalas();
}
function goToStep(n) {
  document.getElementById('panel-' + state.step).classList.remove('is-active');
  state.step = n;
  document.getElementById('panel-' + state.step).classList.add('is-active');
  updateStepline();
  updateNavState();
  // El modo "editor full-size" (chrome compacto, sin stepline/título) sólo
  // aplica mientras se está en el Paso 1 con fotos cargadas — en cualquier
  // otro paso el wizard vuelve a verse con su nav completa normal.
  setModoEditorFotos(n === 1 && files.size > 0);
  if (n === 2) {
    entrega.activar().then(() => {
      const dirEl = document.getElementById('entregaDireccion');
      if (dirEl && !dirEl.value) dirEl.value = localStorage.getItem(LS_DIRECCION) || '';
    });
  }
  if (n === 3) { prefillCliente(); actualizarVistaDatos(); actualizarVisibilidadCtaCuenta(); }
  if (n === 4) renderResumenFinal();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
document.getElementById('btnNext').addEventListener('click', async () => {
  if (!stepValido(state.step)) return;
  if (state.step === 1) {
    const btnNext = document.getElementById('btnNext');
    btnNext.disabled = true;
    const ok = await subirTodasLasFotos();
    btnNext.disabled = !stepValido(state.step);
    if (!ok) return; // el overlay queda abierto mostrando el error; la tarjeta con problema también lo señala
  }
  if (state.step < 4) goToStep(state.step + 1);
});
document.getElementById('btnBack').addEventListener('click', () => {
  if (state.step > 1) goToStep(state.step - 1);
});

/* =========================================================
   RESULTADO DEL PAGO (vuelta desde Mercado Pago, mismo index.html)
   ========================================================= */
const RESULTADOS = {
  aprobado: {
    eyebrow: 'PAGO APROBADO',
    titulo: '¡Listo! Tu pedido está confirmado',
    texto: 'Ya registramos el pago y tu pedido pasó a producción. Te vamos a avisar cuando esté en camino.',
    color: '#0a7a3d',
  },
  rechazado: {
    eyebrow: 'PAGO RECHAZADO',
    titulo: 'No pudimos procesar el pago',
    texto: 'Mercado Pago rechazó el pago. Podés intentar de nuevo con otro medio de pago desde un nuevo pedido.',
    color: '#c0392b',
  },
  pendiente: {
    eyebrow: 'PAGO PENDIENTE',
    titulo: 'Tu pago está en revisión',
    texto: 'Esto puede pasar con algunos medios de pago (ej. efectivo o transferencia). Te confirmamos por mail o WhatsApp apenas se acredite.',
    color: '#b8860b',
  },
};
function mostrarResultado(estadoKey, trabajoId) {
  const r = RESULTADOS[estadoKey];
  if (!r) return;
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('is-active'));
  document.getElementById('stepline').style.display = 'none';
  document.querySelector('.wizard-nav').style.display = 'none';
  document.getElementById('resultadoDoodle').style.color = r.color;
  document.getElementById('resultadoEyebrow').textContent = r.eyebrow;
  document.getElementById('resultadoTitulo').textContent = r.titulo;
  document.getElementById('resultadoTexto').textContent = r.texto;
  document.getElementById('resultadoTrabajo').textContent = trabajoId ? 'PEDIDO #' + trabajoId : '';
  document.getElementById('panel-resultado').classList.add('is-active');
}
function mostrarResultadoSiCorresponde() {
  const params = new URLSearchParams(window.location.search);
  const estado = params.get('estado');
  if (!estado || !RESULTADOS[estado]) return false;
  mostrarResultado(estado, params.get('trabajo'));
  return true;
}
let pollingPagoId = null;
function iniciarPollingPago(trabajoId) {
  if (pollingPagoId) clearInterval(pollingPagoId);
  const inicio = Date.now();
  const LIMITE_MS = 10 * 60 * 1000;
  pollingPagoId = setInterval(async () => {
    if (Date.now() - inicio > LIMITE_MS) {
      clearInterval(pollingPagoId);
      return;
    }
    try {
      const data = await apiGet('/api/trabajos/estado?trabajo_id=' + trabajoId);
      if (data.pagado) {
        clearInterval(pollingPagoId);
        mostrarResultado('aprobado', trabajoId);
      }
    } catch (err) {
      console.error('Error consultando estado del pago:', err);
    }
  }, 4000);
}
document.getElementById('btnNuevoPedido').addEventListener('click', () => {
  window.location.href = window.location.origin + window.location.pathname;
});

/* =========================================================
   INIT
   ========================================================= */
(async function init() {
  if (mostrarResultadoSiCorresponde()) return;
  await Promise.all([loadProductos(), loadMiPerfil()]);
  updateStepline();
  updateNavState();
})();

/* ---------------------------------------------------------
   SHARE TARGET — recibir archivos compartidos desde el hub
   --------------------------------------------------------- */
const SHARE_CACHE = 'share-target-temp';

// addFiles() calcula el precio usando state.productos (cargado por
// loadProductos() dentro de init(), en paralelo). Si se llama a addFiles
// antes de que ese fetch termine, el precio sale $0 porque no hay catálogo
// todavía. Esperamos acá a que esté listo, con un límite por las dudas de
// que el fetch falle y nunca resuelva.
async function esperarProductos(maxEsperaMs = 8000) {
  const inicio = Date.now();
  while (state.productos.length === 0 && Date.now() - inicio < maxEsperaMs) {
    await new Promise(r => setTimeout(r, 50));
  }
}
// addFiles() activa setModoEditorFotos(true) sin importar el paso actual —
// con carga manual nunca pasa porque solo se puede agregar una foto estando
// ya en el Paso 1. Acá las fotos pueden llegar con el usuario todavía en
// otro paso (por ejemplo, si vuelve atrás), así que las dejamos en espera y
// las soltamos recién cuando efectivamente entra al Paso 1 — enganchando
// goToStep sin tocar su implementación original.
let pendingSharedFiles = null;
const _goToStepOriginal = goToStep;
goToStep = function (n) {
  _goToStepOriginal(n);
  if (n === 1 && pendingSharedFiles) {
    const f = pendingSharedFiles;
    pendingSharedFiles = null;
    addFiles(f);
  }
};
async function loadSharedFilesIfAny() {
  const params = new URLSearchParams(location.search);
  if (params.get('share-target') !== '1') return;
  if (!('caches' in window)) return;

  const cache = await caches.open(SHARE_CACHE);
  const indexRes = await cache.match('/shared-files-index');
  if (!indexRes) return;

  const shared = await indexRes.json();
  const entries = shared.files || [];
  const files = [];

  for (const item of entries) {
    const res = await cache.match(item.key);
    if (!res) continue;
    const blob = await res.blob();
    files.push(new File([blob], item.name, {
      type: item.type,
      lastModified: item.lastModified,
    }));
  }

  // Limpiamos el cache temporal una sola vez que ya los tenemos en memoria.
  await caches.delete(SHARE_CACHE);

  if (files.length === 0) return;

  // Sacamos el query param de la URL para no volver a disparar esto si el
  // usuario refresca la página.
  const url = new URL(location.href);
  url.searchParams.delete('share-target');
  history.replaceState(null, '', url.toString());

  await esperarProductos();
  // Si por algún motivo ya estamos en el Paso 1 (lo más probable en un
  // arranque fresco), disparamos directo. Si no, queda en espera hasta que
  // goToStep(1) lo suelte.
  if (state.step === 1) {
    handleIncomingFiles(files);
  } else {
    pendingSharedFiles = files;
  }
}
function handleIncomingFiles(files) {
  addFiles(files);
}
window.addEventListener('load', loadSharedFilesIfAny);
