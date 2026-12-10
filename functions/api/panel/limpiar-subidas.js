// POST /api/panel/limpiar-subidas   (header x-panel-secret = PANEL_TO_WIZARD_SECRET)
//
// Limpieza del bucket. Reemplaza a la regla de ciclo de vida de 48 h de staging/, que ya no
// sirve para subidas/ porque los archivos de los pedidos reales VIVEN ahí y una regla por edad
// no distingue "carrito abandonado" de "pedido en producción".
//
// Qué borra (solo con ejecutar:true; por defecto es una SIMULACIÓN que no borra nada):
//   1. subidas/…      objetos con más de N horas que NINGÚN pedido referencia en
//                     configuracion.archivos[].r2_key  (carritos abandonados, fotos reemplazadas).
//   2. trabajos/{id}/… objetos con más de N horas cuyo {id} NO existe en la tabla trabajos
//                     (carpetas huérfanas de pedidos de prueba borrados a mano de la base).
// Qué solo INFORMA y nunca borra:
//   3. sobrantes en pedidos vivos: objetos bajo trabajos/{id}/ de un pedido que sí existe pero
//      que su configuración no referencia (p. ej. un id reutilizado por SQLite). Revisarlos a
//      mano antes de borrar.
//
// Body: { ejecutar?: boolean (false), horas_minimas?: number (72, mínimo 24),
//         incluir_trabajos_huerfanos?: boolean (true) }
//
// Presupuesto: cada list/delete/query cuenta como una operación de la invocación. Se corta a
// 40 (conservador para el plan Free; configurable con la variable LIMPIEZA_MAX_OPERACIONES) y
// devuelve incompleto:true. Ojo: cada corrida arranca desde el principio del prefijo, así que si
// hay muchos objetos vivos en trabajos/ conviene subir el tope (Paid) o correr con
// incluir_trabajos_huerfanos:false.

const MAX_OPERACIONES_DEFAULT = 40; // plan Free = 50 por invocación. En Workers Paid: variable LIMPIEZA_MAX_OPERACIONES=900
const EJEMPLOS = 20;

export async function onRequestPost({ request, env }) {
  const secreto = request.headers.get('x-panel-secret');
  if (!env.PANEL_TO_WIZARD_SECRET || secreto !== env.PANEL_TO_WIZARD_SECRET) {
    return Response.json({ error: 'No autorizado.' }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const ejecutar = body.ejecutar === true;
  const horas = Math.max(24, Number(body.horas_minimas) || 72);
  const incluirHuerfanos = body.incluir_trabajos_huerfanos !== false;
  const corte = Date.now() - horas * 3600 * 1000;
  const MAX_OPERACIONES = Number(env.LIMPIEZA_MAX_OPERACIONES) || MAX_OPERACIONES_DEFAULT;

  let operaciones = 0;
  const hayPresupuesto = () => operaciones + 2 <= MAX_OPERACIONES; // 1 list + 1 delete por página
  let incompleto = false;

  try {
    // --- Qué está referenciado --------------------------------------------------------
    operaciones++;
    const { results: filasRef } = await env.DB.prepare(
      `SELECT DISTINCT json_extract(a.value, '$.r2_key') AS k
         FROM trabajos t, json_each(t.configuracion, '$.archivos') a
        WHERE json_extract(a.value, '$.r2_key') IS NOT NULL`
    ).all();
    const referenciadas = new Set(filasRef.map(f => f.k));

    operaciones++;
    const { results: filasIds } = await env.DB.prepare('SELECT id FROM trabajos').all();
    const idsExistentes = new Set(filasIds.map(f => String(f.id)));

    const resumen = () => ({ objetos: 0, bytes: 0, ejemplos: [] });
    const subidasSinPedido = resumen();
    const trabajosHuerfanos = resumen();
    const sobrantes = resumen();
    const anotar = (r, obj) => {
      r.objetos++;
      r.bytes += obj.size || 0;
      if (r.ejemplos.length < EJEMPLOS) r.ejemplos.push(obj.key);
    };
    let borrados = 0;
    let errores = 0;

    // Recorre un prefijo página por página; `clasificar(obj)` devuelve 'borrar' | 'informar' | null.
    const barrer = async (prefijo, clasificar) => {
      let cursor;
      do {
        if (!hayPresupuesto()) { incompleto = true; return; }
        operaciones++;
        const pagina = await env.BUCKET.list({ prefix: prefijo, cursor, limit: 1000 });
        const aBorrar = [];
        for (const obj of pagina.objects) {
          const accion = clasificar(obj);
          if (accion === 'borrar') aBorrar.push(obj);
        }
        if (ejecutar && aBorrar.length) {
          operaciones++;
          try {
            await env.BUCKET.delete(aBorrar.map(o => o.key)); // hasta 1000 keys en 1 operación
            borrados += aBorrar.length;
          } catch (err) {
            errores += aBorrar.length;
            console.error('limpiar-subidas: error borrando lote:', err);
          }
        }
        cursor = pagina.truncated ? pagina.cursor : undefined;
      } while (cursor);
    };

    const esViejo = (obj) => obj.uploaded && obj.uploaded.getTime() < corte;

    // 1) subidas/ sin pedido
    await barrer('subidas/', (obj) => {
      if (!esViejo(obj) || referenciadas.has(obj.key)) return null;
      anotar(subidasSinPedido, obj);
      return 'borrar';
    });

    // 2) y 3) trabajos/
    if (incluirHuerfanos && !incompleto) {
      await barrer('trabajos/', (obj) => {
        if (!esViejo(obj)) return null;
        const id = obj.key.split('/')[1];
        if (!idsExistentes.has(id)) { anotar(trabajosHuerfanos, obj); return 'borrar'; }
        if (!referenciadas.has(obj.key)) { anotar(sobrantes, obj); return 'informar'; }
        return null;
      });
    }

    return Response.json({
      ok: true,
      modo: ejecutar ? 'ejecucion' : 'simulacion',
      horas_minimas: horas,
      subidas_sin_pedido: subidasSinPedido,
      trabajos_huerfanos: trabajosHuerfanos,
      sobrantes_en_pedidos_vivos: { ...sobrantes, nota: 'Solo informativo: no se borran desde acá. Revisalos a mano.' },
      borrados,
      errores,
      incompleto,
      operaciones,
      ...(incompleto ? { aviso: 'Se alcanzó el tope de operaciones por ejecución. Volvé a correrlo para seguir.' } : {}),
    });
  } catch (err) {
    console.error('limpiar-subidas:', err);
    return Response.json({ error: err.message || 'No se pudo completar la limpieza.' }, { status: 500 });
  }
}
