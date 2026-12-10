// Sube archivos a R2 DIRECTO a su ubicación definitiva: subidas/{sesion}/{ts}-{rand}-{nombre}.
//
// Antes (staging/ + "confirmar"): al crear el pedido, /api/trabajos copiaba cada archivo a
// trabajos/{id}/ (get + put + delete, pasando todo el contenido por el Worker) y borraba el
// original. Eso hacía que "Confirmar pedido" tardara ~3-4 s POR ARCHIVO y que, con muchos
// archivos, se agotara el tiempo (524) o el presupuesto de operaciones de la invocación.
//
// Ahora: el archivo queda donde se subió y el pedido guarda esa r2_key. La protección contra
// carritos abandonados ya no es una regla de ciclo de vida (que no distingue archivos con
// pedido de archivos sin pedido) sino el job de limpieza panel/limpiar-subidas.js, que borra
// lo que ningún pedido referencia y tiene más de N horas.
//
// IMPORTANTE: sacar del bucket la regla de ciclo de vida de 48 h sobre el prefijo subidas/
// (si se creó sobre "todo el bucket" o sobre "subidas/", borraría archivos de pedidos reales).
// La regla sobre staging/ puede quedar mientras haya clientes con la versión vieja del wizard.

import { sanitizarNombreArchivo, TAMANO_MAXIMO_BYTES, TIPOS_PERMITIDOS } from './lib/r2.js';

export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);
  const nombreOriginal = url.searchParams.get('nombre') || 'archivo';
  const sesion = url.searchParams.get('sesion');

  if (!sesion || !/^[a-zA-Z0-9-]{8,80}$/.test(sesion)) {
    return Response.json({ error: 'Falta un identificador de sesión válido.' }, { status: 400 });
  }

  const contentType = request.headers.get('content-type') || 'application/octet-stream';
  if (!TIPOS_PERMITIDOS.includes(contentType)) {
    return Response.json({ error: `Tipo de archivo no permitido: ${contentType}` }, { status: 415 });
  }

  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > TAMANO_MAXIMO_BYTES) {
    return Response.json({ error: `El archivo supera el máximo permitido de ${TAMANO_MAXIMO_BYTES / (1024 * 1024)} MB.` }, { status: 413 });
  }
  if (!contentLength) {
    return Response.json({ error: 'No se pudo determinar el tamaño del archivo.' }, { status: 400 });
  }

  // Sufijo aleatorio: dos archivos con el mismo nombre subidos en el mismo milisegundo
  // (fotos de cámara con nombres iguales, subidas en paralelo) no se pisan.
  const nombreSanitizado = sanitizarNombreArchivo(nombreOriginal);
  const sufijo = crypto.randomUUID().slice(0, 8);
  const key = `subidas/${sesion}/${Date.now()}-${sufijo}-${nombreSanitizado}`;

  try {
    await env.BUCKET.put(key, request.body, {
      httpMetadata: { contentType },
      customMetadata: { nombreOriginal },
    });
    return Response.json({ key });
  } catch (err) {
    console.error('Error subiendo archivo a R2:', err);
    return Response.json({ error: 'No se pudo subir el archivo. Probá de nuevo.' }, { status: 500 });
  }
}

export async function onRequestDelete({ request, env }) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key');

  // Solo subidas/ (y staging/ del flujo viejo). Nunca trabajos/ ni comprobantes/.
  const esSubida = !!key && key.startsWith('subidas/');
  const esStaging = !!key && key.startsWith('staging/');
  if (!esSubida && !esStaging) {
    return Response.json({ error: 'Key inválida.' }, { status: 400 });
  }

  try {
    // Ahora los archivos de un pedido creado SIGUEN en subidas/: este endpoint es público,
    // así que se niega a borrar nada de una sesión que ya tiene pedido.
    if (esSubida) {
      const sesion = key.split('/')[1] || '';
      const pedido = await env.DB.prepare(
        'SELECT id FROM trabajos WHERE sesion_subida = ? LIMIT 1'
      ).bind(sesion).first();
      if (pedido) {
        return Response.json({ error: 'Ese archivo pertenece a un pedido ya creado.' }, { status: 409 });
      }
    }
    await env.BUCKET.delete(key);
    return Response.json({ ok: true });
  } catch (err) {
    console.error('Error borrando archivo subido:', err);
    return Response.json({ error: 'No se pudo borrar el archivo.' }, { status: 500 });
  }
}
