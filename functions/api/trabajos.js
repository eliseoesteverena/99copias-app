import { calcularPrecio } from './lib/precio.js';
import { sanitizarNombreArchivo } from './lib/r2.js';
import { horasMinimasPedido, cargaDesdeItems, cumpleAnticipacion } from './lib/produccion.js';
import { calcularEnvio } from './lib/envio.js';
import { createAuth } from './lib/auth.js';
import { notificarEventoTrabajo } from './lib/notificaciones.js';

const REGEX_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REGEX_SESION = /^[a-zA-Z0-9-]{8,80}$/;

// Lista TODAS las keys bajo un prefijo con 1 operación por cada 1000 objetos (en vez de un
// `get` por archivo: con 94 PDFs eran 94 operaciones solo para verificar que existían).
async function listarObjetos(bucket, prefijo) {
  const existentes = new Map(); // key -> size
  let cursor;
  do {
    const res = await bucket.list({ prefix: prefijo, cursor, limit: 1000 });
    for (const o of res.objects) existentes.set(o.key, o.size);
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return existentes;
}

// Firma de un archivo del pedido: sirve para decidir si un reintento es "el mismo pedido".
const firmaArchivo = (a) => [a && a.r2_key, a && a.copias, a && a.primario, a && a.acabado,
  a && a.paginas, a && a.rango, a && a.faz, a && a.paginas_por_carilla].join('|');

function parsearConfiguracion(texto) {
  try { return JSON.parse(texto) || {}; } catch { return {}; }
}

// ¿El pedido previo (misma sesion_subida) es el mismo que se está intentando crear ahora?
function esMismoPedido(previo, { archivos, zona_id, turno_entrega_id, fecha_entrega, direccion_entrega }) {
  const cfg = parsearConfiguracion(previo.configuracion);
  const a = (cfg.archivos || []).map(firmaArchivo).sort();
  const b = archivos.map(firmaArchivo).sort();
  return a.length === b.length && a.every((x, i) => x === b[i])
    && Number(previo.zona_id) === Number(zona_id)
    && Number(previo.turno_entrega_id) === Number(turno_entrega_id)
    && String(previo.fecha_entrega) === String(fecha_entrega)
    && String(previo.direccion_entrega) === String(direccion_entrega);
}

// Misma forma de respuesta que la creación normal, reconstruida desde lo guardado.
function respuestaDePedidoExistente(previo) {
  const cfg = parsearConfiguracion(previo.configuracion);
  const costoEnvio = Number(previo.costo_envio) || 0;
  return Response.json({
    trabajo_id: previo.id,
    total: previo.total,
    subtotal_impresion: previo.total - costoEnvio,
    con_envio: !!previo.con_envio,
    costo_envio: costoEnvio,
    items: cfg.items || [],
    repetido: true, // informativo: era un reintento; no se vuelve a notificar a nadie
  });
}

const SQL_PEDIDO_POR_SESION = `SELECT id, user_id, total, costo_envio, con_envio, configuracion, zona_id,
  turno_entrega_id, fecha_entrega, direccion_entrega FROM trabajos WHERE sesion_subida = ?`;

// LEGACY (flujo viejo staging/ -> trabajos/{id}/). Solo para clientes con el app.js anterior
// todavía cargado (service worker / pestañas abiertas durante el despliegue). Se puede borrar
// cuando ya no queden. Mejoras respecto del código original: cada `get` se hace justo antes de
// su `put` (antes se abrían todos al inicio y los bodies esperaban abiertos) y se mueve de a 4.
async function confirmarArchivosLegacy(env, trabajoId, archivos) {
  const resultado = new Array(archivos.length);
  let proximo = 0;
  const trabajador = async () => {
    for (;;) {
      const i = proximo++;
      if (i >= archivos.length) return;
      const a = archivos[i];
      const keyFinal = `trabajos/${trabajoId}/${i + 1}-${sanitizarNombreArchivo(a.nombre || `archivo-${i + 1}`)}`;
      try {
        const obj = await env.BUCKET.get(a.r2_key);
        if (!obj) throw new Error('El archivo ya no está en staging.');
        await env.BUCKET.put(keyFinal, obj.body, {
          httpMetadata: obj.httpMetadata,
          customMetadata: obj.customMetadata,
        });
        await env.BUCKET.delete(a.r2_key);
        resultado[i] = { ...a, r2_key: keyFinal };
      } catch (err) {
        console.error(`Error confirmando archivo ${a.r2_key} -> ${keyFinal}:`, err);
        resultado[i] = { ...a, r2_key: a.r2_key, error_confirmacion: String((err && err.message) || err) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, archivos.length) }, trabajador));
  return resultado;
}

// En Pages Functions el contexto SÍ trae `waitUntil` (context.waitUntil, no
// context.ctx.waitUntil): permite seguir trabajando después de responder.
// Si por algún motivo no está, se espera la promesa (comportamiento anterior).
export async function onRequestPost({ request, env, waitUntil }) {
  const enSegundoPlano = async (promesa) => {
    if (typeof waitUntil === 'function') waitUntil(promesa);
    else await promesa;
  };
  try {
    // --- Sesión (Better Auth) --------------------------------------------
    // A partir de Fase 1, todo pedido cuelga de un user_id — anónimo o
    // logueado, nunca de un `clientes.id` propio (esa tabla ya no existe,
    // ver migracion_trabajos_user_id.sql). El frontend siempre debería tener
    // una sesión anónima creada al cargar el wizard (auth-client.js); si acá
    // no hay sesión, algo falló antes (cookie bloqueada, sesión expirada) —
    // se lo pedimos de vuelta al cliente en vez de crear un usuario server-side
    // por afuera del flujo normal de auth.
    const auth = createAuth(env);
    const sessionData = await auth.api.getSession({ headers: request.headers });
    if (!sessionData || !sessionData.user) {
      return Response.json(
        { error: 'Tu sesión expiró o no se pudo verificar. Recargá la página e intentá de nuevo.' },
        { status: 401 }
      );
    }
    const userId = sessionData.user.id;

    const body = await request.json();
    const { cliente, zona_id, turno_entrega_id, fecha_entrega, direccion_entrega, archivos, categoria, sesion_subida } = body;

    // Medio de pago elegido en el Paso 4 del wizard. Hoy el frontend NO lo manda
    // (decide recién al llamar a /api/checkout o /api/pago-transferencia), así
    // que se agrega al payload — ver armarPayloadTrabajo en app.js. Sin este
    // dato el mail de "creado" no puede decir cómo pagar. Si falta (wizard
    // viejo, o el de fotos sin actualizar) se asume Mercado Pago.
    // Si no llega (wizard viejo o archivo sin redeployar) queda `undefined` y el
    // mail sale con texto genérico — es preferible a afirmar un medio de pago equivocado.
    const medioPago = ['transferencia', 'mercadopago'].includes(body.medio_pago) ? body.medio_pago : undefined;

    if (!categoria) {
      return Response.json({ error: 'Falta la categoría del pedido.' }, { status: 400 });
    }
    if (!cliente || !cliente.nombre || !cliente.apellido || !cliente.documento_numero) {
      return Response.json({ error: 'Faltan datos del cliente.' }, { status: 400 });
    }
    // El frontend ya exige un email válido, pero el servidor no lo verificaba:
    // sin esto, un pedido podía crearse sin ningún email al que avisarle.
    if (!REGEX_EMAIL.test(String(cliente.email || '').trim())) {
      return Response.json({ error: 'Falta un email válido para avisarte del pedido.' }, { status: 400 });
    }
    if (!zona_id || !turno_entrega_id || !fecha_entrega || !direccion_entrega) {
      return Response.json({ error: 'Faltan datos de entrega.' }, { status: 400 });
    }
    if (!Array.isArray(archivos) || archivos.length === 0) {
      return Response.json({ error: 'El pedido no tiene archivos.' }, { status: 400 });
    }

    const db = env.DB;

    // --- Archivos ---------------------------------------------------------
    // Los archivos ya se subieron a R2 en el paso de archivos, a subidas/{sesion}/...
    // (ver archivos.js). Acá solo se verifica que cada r2_key sea de ESTA sesión de subida
    // (antes el cliente podía mandar cualquier key y el servidor la movía y borraba) y que
    // exista, con un único `list` por prefijo.
    const keys = archivos.map(a => a && a.r2_key);
    const faltante = archivos.findIndex(a => !a || !a.r2_key);
    if (faltante !== -1) {
      return Response.json(
        { error: `El archivo "${(archivos[faltante] && archivos[faltante].nombre) || ''}" todavía no terminó de subirse. Esperá a que termine e intentá de nuevo.` },
        { status: 400 }
      );
    }

    const sesionNueva = typeof sesion_subida === 'string' && REGEX_SESION.test(sesion_subida) ? sesion_subida : null;
    let modoArchivos;     // 'subidas' (flujo actual) | 'legacy' (flujo viejo, ver confirmarArchivosLegacy)
    let sesionArchivos;
    if (sesionNueva && keys.every(k => typeof k === 'string' && k.startsWith(`subidas/${sesionNueva}/`))) {
      modoArchivos = 'subidas';
      sesionArchivos = sesionNueva;
    } else if (keys.every(k => typeof k === 'string' && k.startsWith('staging/'))) {
      const sesiones = new Set(keys.map(k => k.split('/')[1]));
      const unica = [...sesiones][0];
      if (sesiones.size !== 1 || !REGEX_SESION.test(unica || '')) {
        return Response.json({ error: 'Los archivos del pedido no son válidos. Recargá la página y volvé a cargarlos.' }, { status: 400 });
      }
      modoArchivos = 'legacy';
      sesionArchivos = unica;
    } else {
      return Response.json({ error: 'Los archivos del pedido no son válidos. Recargá la página y volvé a cargarlos.' }, { status: 400 });
    }

    // Idempotencia: si esta sesión de subida ya generó un pedido, un reintento (timeout,
    // doble toque, falló el checkout y el cliente vuelve a tocar "Pagar") devuelve ese pedido
    // en vez de crear uno duplicado. Va ANTES de validar cupo: el propio pedido ya cuenta
    // para el cupo del turno y haría fallar su propio reintento.
    if (modoArchivos === 'subidas') {
      const previo = await db.prepare(SQL_PEDIDO_POR_SESION).bind(sesionArchivos).first();
      if (previo) {
        if (previo.user_id !== userId) {
          return Response.json({ error: 'Esta carga de archivos ya fue usada. Recargá la página para armar un pedido nuevo.' }, { status: 409 });
        }
        if (!esMismoPedido(previo, { archivos, zona_id, turno_entrega_id, fecha_entrega, direccion_entrega })) {
          return Response.json({ error: 'Ya generaste un pedido con estos archivos y otros datos. Recargá la página para armar uno nuevo.' }, { status: 409 });
        }
        return respuestaDePedidoExistente(previo);
      }
    }

    const existentes = await listarObjetos(env.BUCKET, `${modoArchivos === 'subidas' ? 'subidas' : 'staging'}/${sesionArchivos}/`);
    for (const a of archivos) {
      if (!existentes.get(a.r2_key)) { // ausente o de 0 bytes
        return Response.json(
          { error: `No encontramos el archivo "${a.nombre || ''}" subido. Volvé al paso de archivos y volvé a cargarlo.` },
          { status: 410 }
        );
      }
    }

    // Precio recalculado en servidor — nunca se confía en el total del cliente.
    // Lo hacemos acá (antes de validar el turno) porque necesitamos el total de
    // carillas del pedido para saber cuántas horas de anticipación requiere.
    const { items, total } = await calcularPrecio(db, archivos, categoria);
    const carillasTotal = items.reduce((acc, it) => acc + it.carillas, 0);

    // Turno: existencia, excepciones, cupo y tiempo mínimo de producción.
    const turno = await db.prepare(
      'SELECT hora_inicio, capacidad_maxima, activo FROM turnos_entrega WHERE id = ?'
    ).bind(turno_entrega_id).first();
    // Un turno eliminado o desactivado desde el Panel ya no se puede reservar, aunque el
    // cliente haya abierto el wizard antes y todavía lo tenga en pantalla.
    if (!turno || !turno.activo) return Response.json({ error: 'El turno elegido ya no existe.' }, { status: 409 });

    const excepcion = await db.prepare(
      'SELECT * FROM turnos_excepciones WHERE turno_entrega_id = ? AND fecha = ?'
    ).bind(turno_entrega_id, fecha_entrega).first();
    if (excepcion && excepcion.tipo === 'cancelado') {
      return Response.json({ error: 'Ese turno fue cancelado para la fecha elegida.' }, { status: 409 });
    }

    const horaInicio = (excepcion && excepcion.tipo === 'horario_modificado' && excepcion.hora_inicio)
      ? excepcion.hora_inicio
      : turno.hora_inicio;
    const capacidadMaxima = (excepcion && excepcion.tipo === 'capacidad_modificada')
      ? excepcion.capacidad_maxima
      : turno.capacidad_maxima;

    if (capacidadMaxima != null) {
      const ocupadosRow = await db.prepare(
        'SELECT COUNT(*) as n FROM trabajos WHERE turno_entrega_id = ? AND fecha_entrega = ?'
      ).bind(turno_entrega_id, fecha_entrega).first();
      if (ocupadosRow.n >= capacidadMaxima) {
        return Response.json({ error: 'Ese turno ya no tiene cupo disponible.' }, { status: 409 });
      }
    }

    // Rige la regla más exigente: la de categoría (sobre el total del pedido) o la de
    // cualquier producto (sobre la cantidad de ese producto) — ver lib/produccion.js.
    const { horas: horasMinimas, origen } = await horasMinimasPedido(
      db, categoria, carillasTotal, cargaDesdeItems(items)
    );
    if (!cumpleAnticipacion(fecha_entrega, horaInicio, horasMinimas)) {
      const detalle = origen
        ? `Este pedido incluye ${origen.cantidad} × "${origen.descripcion}", que necesita`
        : `Este pedido (${carillasTotal} carillas) necesita`;
      return Response.json({
        error: `${detalle} al menos ${horasMinimas}hs de anticipación — elegí un turno más adelante.`,
      }, { status: 409 });
    }

    // --- Upsert de perfil_fiscal por user_id (1:1 con la sesión) ----------
    // Reemplaza el upsert anterior de `clientes` por (documento_tipo,
    // documento_numero). Ahora la fila siempre existe o se crea atada al
    // user_id de la sesión (DEC-A/DEC-E, HANDOFF_AUTENTICACION_Y_FLUJO.md).
    // El UNIQUE(documento_tipo, documento_numero) de la tabla sigue siendo
    // la defensa contra duplicar un mismo DNI/CUIT — si ese documento ya
    // está asociado a OTRO user_id, el INSERT/UPDATE falla acá y se lo
    // comunicamos con claridad en vez de dejar pasar un error 500 genérico.
    const docTipo = cliente.documento_tipo === 'cuit' ? 'cuit' : 'dni';
    try {
      const perfilExistente = await db.prepare(
        'SELECT user_id FROM perfil_fiscal WHERE user_id = ?'
      ).bind(userId).first();

      if (perfilExistente) {
        await db.prepare(
          `UPDATE perfil_fiscal
           SET nombre = ?, apellido = ?, documento_tipo = ?, documento_numero = ?, celular = ?, email_contacto = ?
           WHERE user_id = ?`
        ).bind(cliente.nombre, cliente.apellido, docTipo, cliente.documento_numero, cliente.celular || null, cliente.email || null, userId).run();
      } else {
        await db.prepare(
          `INSERT INTO perfil_fiscal (user_id, nombre, apellido, documento_tipo, documento_numero, celular, email_contacto)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(userId, cliente.nombre, cliente.apellido, docTipo, cliente.documento_numero, cliente.celular || null, cliente.email || null).run();
      }
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (msg.includes('UNIQUE')) {
        return Response.json({
          error: `Ese ${docTipo.toUpperCase()} ya está asociado a otra cuenta. Iniciá sesión con esa cuenta para continuar, o contactanos si te parece un error.`,
        }, { status: 409 });
      }
      throw err;
    }

    const categoriaRow = await db.prepare('SELECT id FROM categorias WHERE codigo = ?').bind(categoria).first();
    const categoriaId = categoriaRow ? categoriaRow.id : null;

    // Envío: precio de la zona con el descuento por volumen que corresponda —
    // o $0 si la zona es "retiro en local". Se recalcula acá, nunca se confía en
    // lo que mande el cliente, y queda congelado en el pedido.
    const { con_envio, costo_envio } = await calcularEnvio(db, zona_id, categoria, carillasTotal);
    const totalConEnvio = total + costo_envio;
    const configuracionInicial = JSON.stringify({ archivos, items });

    // Flujo actual: la r2_key ya es la definitiva, la configuración se guarda completa en el
    // INSERT y no hay nada que mover. `sesion_subida` (UNIQUE) cubre el doble toque
    // simultáneo: el segundo INSERT falla y se devuelve el pedido que ganó.
    let trabajoId;
    try {
      const insertTrabajo = await db.prepare(
        `INSERT INTO trabajos (user_id, configuracion, estado, total, direccion_entrega, fecha_entrega, zona_id, turno_entrega_id, categoria_id, con_envio, costo_envio, pagado, sesion_subida)
         VALUES (?, ?, 'pendiente', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).bind(userId, configuracionInicial, totalConEnvio, direccion_entrega, fecha_entrega, zona_id, turno_entrega_id, categoriaId,
        con_envio ? 1 : 0, costo_envio, modoArchivos === 'subidas' ? sesionArchivos : null).run();
      trabajoId = insertTrabajo.meta.last_row_id;
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (modoArchivos === 'subidas' && /UNIQUE/i.test(msg) && msg.includes('sesion_subida')) {
        const previo = await db.prepare(SQL_PEDIDO_POR_SESION).bind(sesionArchivos).first();
        if (previo && previo.user_id === userId) return respuestaDePedidoExistente(previo);
        return Response.json({ error: 'Esta carga de archivos ya fue usada. Recargá la página para armar un pedido nuevo.' }, { status: 409 });
      }
      throw err;
    }

    // LEGACY: solo el flujo viejo (staging/) necesita mover archivos y reescribir la config.
    if (modoArchivos === 'legacy') {
      const archivosConfirmados = await confirmarArchivosLegacy(env, trabajoId, archivos);
      await db.prepare('UPDATE trabajos SET configuracion = ? WHERE id = ?')
        .bind(JSON.stringify({ archivos: archivosConfirmados, items }), trabajoId)
        .run();
    }

    // Notificación al Panel — sin cambios respecto al código actual (ver
    // PROJECT_HANDOFF.md sección 8): sigue siendo un `await` simple sin
    // `ctx.waitUntil` (bloqueante) con catch silencioso. No se toca acá para
    // no mezclar ese pendiente ya conocido con el cambio de Fase 1.
    // [Cambio] Ambos avisos (Panel y cliente) pasan a segundo plano con
    // waitUntil: antes cada uno bloqueaba la respuesta (fetch al Panel + envío
    // de push/email), y el cliente esperaba todo eso antes de poder ir a pagar.
    // Los dos siguen siendo "no críticos": si fallan, el pedido ya está creado.
    await enSegundoPlano((async () => {
      try {
        await fetch('https://99copias-panel.pages.dev/api/push/notificar-pedido', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-webhook-secret': env.PANEL_WEBHOOK_SECRET },
          body: JSON.stringify({ trabajo_id: trabajoId }),
        });
      } catch {
        // silencioso, igual que antes — ver deuda documentada en PROJECT_HANDOFF.md
      }
    })());

    // Aviso al cliente: push si tiene activado, si no email. medioPago permite
    // que el mail diga cómo pagar (transferencia: datos + subir comprobante;
    // Mercado Pago: completar el pago). notificarEventoTrabajo no lanza.
    await enSegundoPlano(notificarEventoTrabajo(env, trabajoId, 'creado', { medioPago }));

    return Response.json({ trabajo_id: trabajoId, total: totalConEnvio, subtotal_impresion: total, con_envio, costo_envio, items });
  } catch (err) {
    console.error(err);
    return Response.json({ error: err.message || 'No se pudo crear el trabajo.' }, { status: 500 });
  }
}