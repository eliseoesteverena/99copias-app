// Cálculo de precio — única fuente de verdad, corre en el servidor.
//
// Reglas:
//  - 1 página = 1 carilla, siempre (el faz simple/doble no cambia el conteo de carillas,
//    es un dato operativo para el taller).
//  - "Páginas por carilla" (1/2/4/6) es imposición: cuántas páginas lógicas entran en una
//    hoja física. hojas_fisicas = ceil(páginas_del_rango / páginas_por_carilla) — es lo que
//    efectivamente se imprime y se factura por copia. carillas = hojas_fisicas × copias.
//  - Cada archivo elige UN producto "primario" (jerarquia='primario') — ej. ByN o Color —
//    y se cobra por carilla × copias. Puede haber más de un primario habilitado a la vez
//    dentro de una categoría; el archivo tiene que indicar cuál eligió (a.primario, un código).
//  - Cada archivo elige UN acabado (Suelto / Abrochado / Anillado / Clip), producto
//    "secundario", independiente del primario. Se cobra 1 vez por cada copia del archivo.
//    El mínimo de páginas de un acabado (ej. Anillado) se compara contra las HOJAS FÍSICAS
//    por copia, no contra las páginas lógicas — lo que se anilla son hojas, no páginas.
//  - Los productos se identifican por `codigo` (estable), nunca por `descripcion` (editable).
//  - El precio final SIEMPRE se recalcula acá, nunca se confía en el total que manda el cliente.
//  - ESCALAS POR CANTIDAD (solo productos primarios, tabla `productos_escalas`): el precio unitario
//    depende de la cantidad TOTAL de carillas de ese producto en el pedido (suma de todos los archivos),
//    no de cada archivo por separado. Todo el producto se cobra al precio del tramo que corresponda
//    (no es acumulativo): tramo = el de mayor `desde` ≤ cantidad. El último tramo es siempre abierto.
//    Un producto SIN escalas se cobra con `productos.precio`, exactamente como antes.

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

// Trae el catálogo utilizable por una categoría: los productos propios de esa categoría
// + los transversales (categoria_id NULL, ej. los acabados). Indexado por `codigo`.
// Cada producto trae `escalas`: [{ desde, precio }] ordenado por `desde` ([] si no tiene).
export async function catalogoDeCategoria(db, categoriaCodigo) {
  const { results: productos } = await db.prepare(
    `SELECT p.id, p.descripcion, p.precio, p.jerarquia, p.codigo, p.paginas_minimas
       FROM productos p
       LEFT JOIN categorias c ON c.id = p.categoria_id
      WHERE p.habilitado = 1
        AND (c.codigo = ? OR p.categoria_id IS NULL)`
  ).bind(categoriaCodigo).all();

  // Una sola consulta (constante, no depende de la cantidad de archivos del pedido).
  let escalas = [];
  try {
    const r = await db.prepare(
      `SELECT e.producto_id, e.cantidad_desde AS desde, e.precio
         FROM productos_escalas e
        WHERE e.producto_id IN (
                SELECT p.id FROM productos p
                  LEFT JOIN categorias c ON c.id = p.categoria_id
                 WHERE p.habilitado = 1 AND (c.codigo = ? OR p.categoria_id IS NULL))
        ORDER BY e.producto_id, e.cantidad_desde`
    ).bind(categoriaCodigo).all();
    escalas = r.results || [];
  } catch (err) {
    // Si todavía no se corrió la migración, el sistema se comporta como antes (sin escalas).
    if (/no such table/i.test(String((err && err.message) || err))) {
      console.warn('productos_escalas no existe: se calcula solo con productos.precio (¿falta la migración?)');
    } else {
      throw err;
    }
  }
  const escalasPorProducto = new Map();
  for (const e of escalas) {
    if (!escalasPorProducto.has(e.producto_id)) escalasPorProducto.set(e.producto_id, []);
    escalasPorProducto.get(e.producto_id).push({ desde: e.desde, precio: e.precio });
  }
  for (const p of productos) p.escalas = escalasPorProducto.get(p.id) || [];

  const porCodigo = Object.fromEntries(productos.filter(p => p.codigo).map(p => [p.codigo, p]));
  const primarios = productos.filter(p => p.jerarquia === 'primario');
  const secundarios = productos.filter(p => p.jerarquia === 'secundario');
  return { productos, porCodigo, primarios, secundarios };
}

// Precio unitario de un producto para una cantidad total dada.
// Devuelve { precio, desde }: `desde` es el mínimo del tramo aplicado, o null si el producto no tiene
// escalas (se usa productos.precio). Con escalas elige el tramo de mayor `desde` ≤ cantidad; si la
// cantidad quedara por debajo del primer tramo (dato mal cargado) usa el primero.
// (El cliente tiene un espejo de esta función en cada app.js.)
export function tramoPara(producto, cantidad) {
  const escalas = producto.escalas || [];
  if (!escalas.length) return { precio: producto.precio, desde: null };
  let elegido = null;
  for (const e of escalas) {
    if (e.desde <= cantidad && (!elegido || e.desde > elegido.desde)) elegido = e;
  }
  if (!elegido) elegido = escalas.reduce((a, b) => (b.desde < a.desde ? b : a));
  return { precio: elegido.precio, desde: elegido.desde };
}

// archivos: [{ paginas, copias, rango, primario, acabado, paginas_por_carilla }]
// primario / acabado son códigos de producto (ej. 'byn_a4', 'anillado').
export async function calcularPrecio(db, archivos, categoriaCodigo) {
  const { porCodigo, primarios } = await catalogoDeCategoria(db, categoriaCodigo);

  if (!primarios.length) {
    throw new Error(`No hay ningún producto primario habilitado para la categoría "${categoriaCodigo}".`);
  }

  // Pasada 1: validar cada archivo y contar. Además se suman las carillas de cada producto primario
  // en TODO el pedido, porque de ese total depende el tramo de precio (escalas por cantidad).
  const parciales = [];
  const carillasPorPrimario = {};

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

    carillasPorPrimario[primario.codigo] = (carillasPorPrimario[primario.codigo] || 0) + carillas;
    parciales.push({ a, copias, paginasSeleccionadas, paginasPorCarilla, hojasFisicas, carillas, primario, secundario });
  }

  // Pasada 2: precio unitario según la cantidad total del producto, y subtotales por archivo.
  const tramoDe = {};
  for (const codigo of Object.keys(carillasPorPrimario)) {
    tramoDe[codigo] = tramoPara(porCodigo[codigo], carillasPorPrimario[codigo]);
  }

  const items = [];
  let total = 0;

  for (const p of parciales) {
    const tramo = tramoDe[p.primario.codigo];
    const subtotalPrimario = p.carillas * tramo.precio;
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
      // Escalas: precio unitario aplicado, mínimo del tramo (null = producto sin escalas) y
      // carillas de ese producto en todo el pedido (la cantidad que determinó el tramo).
      precio_unitario_primario: tramo.precio,
      escala_primario_desde: tramo.desde,
      carillas_primario_pedido: carillasPorPrimario[p.primario.codigo],
      subtotal_primario: subtotalPrimario,
      producto_secundario_id: p.secundario.id,
      producto_secundario: p.secundario.codigo,
      subtotal_secundario: subtotalSecundario,
      total: totalArchivo,
    });
  }

  return { items, total };
}
