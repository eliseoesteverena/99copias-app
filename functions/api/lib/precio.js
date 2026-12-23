// Cálculo de precio — única fuente de verdad, corre en el servidor.
//
// Reglas:
//  - 1 página = 1 carilla, siempre. "Páginas por carilla" (1/2/4/6) es imposición: cuántas páginas lógicas
//    entran en un lado impreso. hojas_fisicas = ceil(páginas_del_rango / páginas_por_carilla) = lados impresos
//    por copia; carillas = hojas_fisicas × copias. (Ojo: `hojas_fisicas` es en realidad "lados" por copia.)
//  - Cada archivo elige UN producto "primario" (jerarquia='primario') — ej. ByN o Color — y UN acabado
//    ("secundario"), que se cobra 1 vez por copia. El mínimo de un acabado se compara contra hojas_fisicas.
//  - Los productos se identifican por `codigo`. El precio final SIEMPRE se recalcula acá.
//  - ESCALAS POR CANTIDAD (solo primarios): todo el producto se cobra al precio del tramo que corresponde a la
//    cantidad total del pedido (no acumulativo; tramo = el de mayor `desde` ≤ cantidad; último tramo abierto).
//
//  - FAZ SIMPLE / DOBLE (nuevo). Un producto primario puede tener precios propios de doble faz
//    (`productos.precio_doble` fijo, y/o tramos en `productos_escalas_doble`). Mientras NO los tenga, se cobra
//    exactamente como antes: por carilla, con el tramo según el total de carillas ("modo carilla").
//    Cuando los tiene ("modo hoja"):
//      · la unidad de cobro es la HOJA DE PAPEL: simple = 1 hoja por carilla; doble = ceil(lados / 2) hojas por
//        copia (una hoja doble faz = 2 carillas);
//      · cada faz tiene su propia lista de precios y cuenta sus propias hojas para elegir el tramo
//        (hojas simple → `escalas`/`precio`; hojas doble → `escalas_doble`/`precio_doble`);
//      · la doble faz solo cuenta si el archivo tiene al menos 2 lados por copia (con 1 no hay dorso); las
//        imágenes y cualquier faz distinta de 'doble' cuentan como simple.
//    En ambos modos `items[].carillas` es lo de siempre (lo usan producción, envío y reportes).

const PAGINAS_POR_CARILLA_VALIDAS = [1, 2, 4, 6];

function contarPaginasEnRango(rango, totalPaginas) {
  totalPaginas = totalPaginas || 1;
  if (!rango || !String(rango).trim()) return totalPaginas;
  const set = new Set();
  String(rango).split(',').forEach(part => {
    part = part.trim();
    const m = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      let a = parseInt(m[1], 10), b = parseInt(m[2], 10);
      if (a > b) [a, b] = [b, a];
      for (let p = a; p <= b; p++) if (p >= 1 && p <= totalPaginas) set.add(p);
    } else if (/^\d+$/.test(part)) {
      const p = parseInt(part, 10);
      if (p >= 1 && p <= totalPaginas) set.add(p);
    }
  });
  return set.size || totalPaginas;
}

const SIN_COLUMNA = /no such column/i;
const SIN_TABLA = /no such table/i;
const msg = (err) => String((err && err.message) || err);

// Trae el catálogo utilizable por una categoría: los productos propios de esa categoría
// + los transversales (categoria_id NULL, ej. los acabados). Indexado por `codigo`.
// Cada producto trae `escalas` (tramos de simple faz, [] si no tiene), `escalas_doble` (tramos de doble faz) y
// `precio_doble` (precio fijo por hoja de doble faz, null si no tiene).
export async function catalogoDeCategoria(db, categoriaCodigo) {
  const sqlProductos = (conDoble) =>
    `SELECT p.id, p.descripcion, p.precio, ${conDoble ? 'p.precio_doble,' : ''} p.jerarquia, p.codigo, p.paginas_minimas
       FROM productos p
       LEFT JOIN categorias c ON c.id = p.categoria_id
      WHERE p.habilitado = 1
        AND (c.codigo = ? OR p.categoria_id IS NULL)`;

  let productos;
  try {
    ({ results: productos } = await db.prepare(sqlProductos(true)).bind(categoriaCodigo).all());
  } catch (err) {
    // Migración de faz sin correr todavía: el sistema se comporta como antes (sin precios de doble faz).
    if (!SIN_COLUMNA.test(msg(err))) throw err;
    console.warn('productos.precio_doble no existe: se calcula sin precios de doble faz (¿falta migracion_faz_precios.sql?)');
    ({ results: productos } = await db.prepare(sqlProductos(false)).bind(categoriaCodigo).all());
  }

  // Una consulta por tabla de tramos (constantes, no dependen de la cantidad de archivos del pedido).
  const leerTramos = async (tabla) => {
    try {
      const r = await db.prepare(
        `SELECT e.producto_id, e.cantidad_desde AS desde, e.precio
           FROM ${tabla} e
          WHERE e.producto_id IN (
                  SELECT p.id FROM productos p
                    LEFT JOIN categorias c ON c.id = p.categoria_id
                   WHERE p.habilitado = 1 AND (c.codigo = ? OR p.categoria_id IS NULL))
          ORDER BY e.producto_id, e.cantidad_desde`
      ).bind(categoriaCodigo).all();
      return r.results || [];
    } catch (err) {
      if (SIN_TABLA.test(msg(err))) {
        console.warn(`${tabla} no existe: se calcula sin esas escalas (¿falta la migración?)`);
        return [];
      }
      throw err;
    }
  };
  const agrupar = (filas) => {
    const m = new Map();
    for (const e of filas) {
      if (!m.has(e.producto_id)) m.set(e.producto_id, []);
      m.get(e.producto_id).push({ desde: e.desde, precio: e.precio });
    }
    return m;
  };
  const simples = agrupar(await leerTramos('productos_escalas'));
  const dobles = agrupar(await leerTramos('productos_escalas_doble'));
  for (const p of productos) {
    p.escalas = simples.get(p.id) || [];
    p.escalas_doble = dobles.get(p.id) || [];
    if (p.precio_doble === undefined) p.precio_doble = null;
  }

  const porCodigo = Object.fromEntries(productos.filter(p => p.codigo).map(p => [p.codigo, p]));
  const primarios = productos.filter(p => p.jerarquia === 'primario');
  const secundarios = productos.filter(p => p.jerarquia === 'secundario');
  return { productos, porCodigo, primarios, secundarios };
}

// ¿Este producto cobra por hoja de papel, con precios propios para simple y doble faz?
// (El cliente tiene un espejo de esta función en cada app.js.)
export function modoPorHoja(producto) {
  return !!producto && (producto.precio_doble != null || (producto.escalas_doble || []).length > 0);
}

// Tramo de mayor `desde` ≤ cantidad; si la cantidad queda por debajo del primero (dato mal cargado) usa el primero.
function elegirTramo(escalas, cantidad) {
  let elegido = null;
  for (const e of escalas) {
    if (e.desde <= cantidad && (!elegido || e.desde > elegido.desde)) elegido = e;
  }
  return elegido || escalas.reduce((a, b) => (b.desde < a.desde ? b : a));
}

// Precio unitario (por carilla) de un producto para una cantidad total dada, con la lista de SIMPLE faz.
// Devuelve { precio, desde }: `desde` es el mínimo del tramo aplicado, o null si no tiene escalas.
export function tramoPara(producto, cantidad) {
  const escalas = producto.escalas || [];
  if (!escalas.length) return { precio: producto.precio, desde: null };
  const t = elegirTramo(escalas, cantidad);
  return { precio: t.precio, desde: t.desde };
}

// Precio por hoja según la faz. Simple = lista de simple faz. Doble = tramos de doble faz si los hay; si no, el
// precio fijo `precio_doble` (y, sin ninguno, 2 × el precio simple, que es lo que se cobraba por carilla).
export function tramoParaFaz(producto, cantidad, faz) {
  if (faz !== 'doble') return tramoPara(producto, cantidad);
  const escalas = producto.escalas_doble || [];
  if (escalas.length) {
    const t = elegirTramo(escalas, cantidad);
    return { precio: t.precio, desde: t.desde };
  }
  return { precio: producto.precio_doble != null ? producto.precio_doble : producto.precio * 2, desde: null };
}

// archivos: [{ paginas, copias, rango, primario, acabado, paginas_por_carilla, faz }]
// primario / acabado son códigos de producto (ej. 'byn_a4', 'anillado').
export async function calcularPrecio(db, archivos, categoriaCodigo) {
  const { porCodigo, primarios } = await catalogoDeCategoria(db, categoriaCodigo);

  if (!primarios.length) {
    throw new Error(`No hay ningún producto primario habilitado para la categoría "${categoriaCodigo}".`);
  }

  // Pasada 1: validar cada archivo y contar. Por cada producto primario se suman, en TODO el pedido, las carillas
  // y las hojas de papel de cada faz: de eso depende el tramo de precio.
  const parciales = [];
  const medidas = {}; // codigo -> { carillas, simple, doble }  (simple/doble = hojas de papel)

  for (const a of archivos) {
    const totalPaginas = Math.max(1, parseInt(a.paginas, 10) || 1);
    const copias = Math.max(1, parseInt(a.copias, 10) || 1);
    const paginasSeleccionadas = contarPaginasEnRango(a.rango, totalPaginas);

    const paginasPorCarilla = parseInt(a.paginas_por_carilla, 10) || 1;
    if (!PAGINAS_POR_CARILLA_VALIDAS.includes(paginasPorCarilla)) {
      throw new Error(`Páginas por carilla inválido: "${a.paginas_por_carilla || ''}" (válidos: ${PAGINAS_POR_CARILLA_VALIDAS.join(', ')})`);
    }
    const hojasFisicas = Math.ceil(paginasSeleccionadas / paginasPorCarilla);
    const carillas = hojasFisicas * copias;

    // Faz efectiva: solo 'doble' cuenta como doble, y únicamente con al menos 2 lados por copia.
    const faz = (a.faz === 'doble' && hojasFisicas >= 2) ? 'doble' : 'simple';
    const hojasPapel = faz === 'doble' ? Math.ceil(hojasFisicas / 2) * copias : carillas;

    const primario = porCodigo[a.primario];
    if (!primario || primario.jerarquia !== 'primario') {
      throw new Error(`Producto primario inválido o no disponible: "${a.primario || ''}"`);
    }

    const secundario = porCodigo[a.acabado];
    if (!secundario || secundario.jerarquia !== 'secundario') {
      throw new Error(`Acabado inválido o no disponible: "${a.acabado || ''}"`);
    }
    if (secundario.paginas_minimas && hojasFisicas < secundario.paginas_minimas) {
      throw new Error(
        `"${a.nombre || 'Un archivo'}" tiene ${hojasFisicas} hoja(s) física(s) por copia, ` +
        `pero "${secundario.descripcion}" requiere un mínimo de ${secundario.paginas_minimas}.`
      );
    }

    const m = medidas[primario.codigo] || (medidas[primario.codigo] = { carillas: 0, simple: 0, doble: 0 });
    m.carillas += carillas;
    m[faz] += hojasPapel;
    parciales.push({ a, copias, paginasSeleccionadas, paginasPorCarilla, hojasFisicas, carillas, faz, hojasPapel, primario, secundario });
  }

  // Pasada 2: precio unitario según la cantidad correspondiente, y subtotales por archivo.
  const items = [];
  let total = 0;

  for (const p of parciales) {
    const m = medidas[p.primario.codigo];
    const porHoja = modoPorHoja(p.primario);
    // modo hoja: unidad = hoja de papel, tramo según las hojas de SU faz. modo carilla: como siempre.
    const unidades = porHoja ? p.hojasPapel : p.carillas;
    const cantidadTramo = porHoja ? m[p.faz] : m.carillas;
    const tramo = porHoja ? tramoParaFaz(p.primario, cantidadTramo, p.faz) : tramoPara(p.primario, cantidadTramo);

    const subtotalPrimario = unidades * tramo.precio;
    const subtotalSecundario = p.copias * p.secundario.precio;
    const totalArchivo = subtotalPrimario + subtotalSecundario;
    total += totalArchivo;

    items.push({
      nombre: p.a.nombre || null,
      paginas: p.paginasSeleccionadas,
      paginas_por_carilla: p.paginasPorCarilla,
      hojas_fisicas: p.hojasFisicas,
      copias: p.copias,
      carillas: p.carillas,
      producto_primario_id: p.primario.id,
      producto_primario: p.primario.codigo,
      // Faz efectiva y hojas de papel de este archivo (simple: = carillas; doble: la mitad, redondeando por copia).
      faz: p.faz,
      hojas_papel: p.hojasPapel,
      // 'hoja' | 'carilla': unidad en la que se cobró `precio_unitario_primario` (y que multiplica `subtotal_primario`).
      modo_precio: porHoja ? 'hoja' : 'carilla',
      precio_unitario_primario: tramo.precio,
      escala_primario_desde: tramo.desde,
      // Cantidad que determinó el tramo (hojas de esta faz en modo hoja; carillas del producto en modo carilla)
      // y carillas del producto en todo el pedido.
      cantidad_tramo: cantidadTramo,
      carillas_primario_pedido: m.carillas,
      subtotal_primario: subtotalPrimario,
      producto_secundario_id: p.secundario.id,
      producto_secundario: p.secundario.codigo,
      subtotal_secundario: subtotalSecundario,
      total: totalArchivo,
    });
  }

  return { items, total };
}
