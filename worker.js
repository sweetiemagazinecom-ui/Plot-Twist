// ===== Plot Twist · reservas =====
// Pegá TODO este archivo en el editor del Worker de Cloudflare y apretá "Deploy".
// Plot Twist — sistema de reservas (Cloudflare Worker + D1)

const HORAS_RESERVA = 24;            // tiempo para pagar antes de que se liberen las butacas
const MAX_ENTRADAS = 6;
const MAX_COMPROBANTE = 1_800_000;   // caracteres del data URL (~1,3 MB de archivo)

// Localidades ocupadas de la función "f": pagadas, con comprobante enviado,
// o pendientes de menos de 24 h.
const OCUPADAS = `COALESCE((SELECT SUM(r.cantidad) FROM reservas r
  WHERE r.funcion_id = f.id AND (
    r.estado IN ('pagada','comprobante')
    OR (r.estado = 'pendiente' AND r.creada > datetime('now','-${HORAS_RESERVA} hours'))
  )), 0)`;

// Datos por defecto (se pueden pisar con variables en Cloudflare).
const D = {
  PRECIO: '20000',
  ALIAS: 'TEATRO.TV.CINE',
  BANCO: 'BBVA',
  TITULAR: 'Eliana B Migliarini',
  ADMIN_EMAIL: 'elimigli@gmail.com',
  REMITENTE_EMAIL: 'elimigli@gmail.com',
  REMITENTE_NOMBRE: 'Plot Twist · Grupo Clandestino',
};
const v = (env, k) => env[k] || D[k];

// Las tablas se crean solas la primera vez (no hace falta correr SQL a mano).
let baseLista = null;
function prepararBase(env) {
  if (!baseLista) {
    baseLista = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS funciones (id TEXT PRIMARY KEY, etiqueta TEXT NOT NULL, cupo INTEGER NOT NULL,
        abierta INTEGER NOT NULL DEFAULT 1, cierre TEXT NOT NULL, orden INTEGER NOT NULL DEFAULT 0)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS reservas (id INTEGER PRIMARY KEY AUTOINCREMENT, codigo TEXT NOT NULL UNIQUE,
        funcion_id TEXT NOT NULL, nombre TEXT NOT NULL, email TEXT, telefono TEXT, cantidad INTEGER NOT NULL, monto INTEGER NOT NULL,
        estado TEXT NOT NULL, origen TEXT NOT NULL DEFAULT 'web', comprobante TEXT, comprobante_tipo TEXT, notas TEXT,
        creada TEXT NOT NULL, actualizada TEXT NOT NULL)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_reservas_funcion ON reservas(funcion_id, estado)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS ajustes (clave TEXT PRIMARY KEY, valor TEXT)`),
      // Cupos iniciales: 35 para el 8/12 y 79 para el 15/12. Venta online hasta las 20 h (23:00 UTC).
      env.DB.prepare(`INSERT OR IGNORE INTO funciones (id, etiqueta, cupo, abierta, cierre, orden) VALUES
        ('2026-12-08', 'Martes 8 de diciembre · 20 h', 35, 1, '2026-12-08 23:00:00', 1),
        ('2026-12-15', 'Martes 15 de diciembre · 20 h', 79, 1, '2026-12-15 23:00:00', 2)`),
    ]).catch((e) => { baseLista = null; throw e; });
  }
  return baseLista;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (!env.DB) {
      return new Response('Falta conectar la base de datos: en Cloudflare andá a Settings → Bindings → Add → D1 database, con el nombre DB.',
        { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    try {
      await prepararBase(env);
      if (p === '/' || p === '/index.html') return pagina(PAGINA_INICIO);
      if (/^\/admin(\.html|\/)?$/.test(p)) return pagina(PAGINA_ADMIN);
      if (p === '/afiche.jpg') return afiche(env);
      if (p.startsWith('/api/')) return await api(req, env, ctx, url);
      return Response.redirect(url.origin + '/', 302);
    } catch (e) {
      console.error(e);
      return json({ error: 'Ocurrió un error. Probá de nuevo en un momento.' }, 500);
    }
  },
};

const pagina = (h) => new Response(h, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });

async function afiche(env) {
  const r = await env.DB.prepare("SELECT valor FROM ajustes WHERE clave = 'afiche'").first();
  if (!r) return new Response('Sin afiche', { status: 404 });
  const [, tipo, datos] = r.valor.match(/^data:([^;]+);base64,(.*)$/s);
  return new Response(Uint8Array.from(atob(datos), (c) => c.charCodeAt(0)),
    { headers: { 'content-type': tipo, 'cache-control': 'public, max-age=300' } });
}

async function subirAfiche(req, env) {
  const b = (await leerJSON(req)) || {};
  const archivo = String(b.archivo || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(archivo)) return json({ error: 'Tiene que ser una imagen.' }, 400);
  if (archivo.length > MAX_COMPROBANTE) return json({ error: 'La imagen es muy pesada.' }, 400);
  await env.DB.prepare("INSERT INTO ajustes (clave, valor) VALUES ('afiche', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").bind(archivo).run();
  return json({ ok: true });
}

async function api(req, env, ctx, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;

  // ---------- Público ----------
  if (p === '/api/funciones' && m === 'GET') return json(await funcionesPublicas(env));
  if (p === '/api/config' && m === 'GET') {
    return json({ precio: precio(env), alias: v(env, 'ALIAS'), banco: v(env, 'BANCO'), titular: v(env, 'TITULAR'), horas: HORAS_RESERVA, max: MAX_ENTRADAS });
  }
  if (p === '/api/reservas' && m === 'POST') return crearReserva(req, env, ctx);

  let r = p.match(/^\/api\/reservas\/([A-Z0-9]{6})$/);
  if (r && m === 'GET') return consultarReserva(env, r[1], url.searchParams.get('email'));
  r = p.match(/^\/api\/reservas\/([A-Z0-9]{6})\/comprobante$/);
  if (r && m === 'POST') return subirComprobante(req, env, ctx, r[1]);

  // ---------- Admin ----------
  if (p.startsWith('/api/admin/')) {
    if (!env.ADMIN_PASSWORD) return json({ error: 'Todavía no configuraste la contraseña (secreto ADMIN_PASSWORD en Cloudflare).' }, 401);
    if (!(await autorizado(req, env))) return json({ error: 'Contraseña incorrecta' }, 401);
    if (p === '/api/admin/login' && m === 'POST') return json({ ok: true });
    if (p === '/api/admin/resumen' && m === 'GET') return resumenAdmin(env);
    if (p === '/api/admin/reservas' && m === 'POST') return reservaManual(req, env, ctx);
    if (p === '/api/admin/afiche' && m === 'POST') return subirAfiche(req, env);
    r = p.match(/^\/api\/admin\/reservas\/(\d+)\/comprobante$/);
    if (r && m === 'GET') return verComprobante(env, +r[1]);
    r = p.match(/^\/api\/admin\/reservas\/(\d+)$/);
    if (r && m === 'POST') return actualizarReserva(req, env, ctx, +r[1]);
    r = p.match(/^\/api\/admin\/funciones\/([\w-]+)$/);
    if (r && m === 'POST') return actualizarFuncion(req, env, r[1]);
  }
  return json({ error: 'No encontrado' }, 404);
}

// ================= Público =================

async function funcionesPublicas(env) {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.etiqueta, f.cupo, f.abierta, f.cierre, ${OCUPADAS} AS ocupadas
     FROM funciones f ORDER BY f.orden`
  ).all();
  const ahora = new Date().toISOString().replace('T', ' ').slice(0, 19);
  return results.map((f) => {
    const disponibles = Math.max(0, f.cupo - f.ocupadas);
    const abierta = !!f.abierta && ahora < f.cierre && disponibles > 0;
    return { id: f.id, etiqueta: f.etiqueta, disponibles, abierta };
  });
}

async function crearReserva(req, env, ctx) {
  const b = await leerJSON(req);
  if (!b) return json({ error: 'Datos inválidos' }, 400);
  if (b.web) return json({ error: 'Datos inválidos' }, 400); // campo trampa anti-spam

  const nombre = limpiar(b.nombre, 80);
  const email = limpiar(b.email, 120).toLowerCase();
  const telefono = limpiar(b.telefono, 30);
  const cantidad = parseInt(b.cantidad, 10);
  const funcion = limpiar(b.funcion_id, 20);

  if (nombre.length < 3) return json({ error: 'Ingresá tu nombre y apellido.' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'Ingresá un email válido.' }, 400);
  if (telefono.replace(/\D/g, '').length < 8) return json({ error: 'Ingresá un número de WhatsApp válido.' }, 400);
  if (!(cantidad >= 1 && cantidad <= MAX_ENTRADAS)) return json({ error: `Podés reservar entre 1 y ${MAX_ENTRADAS} entradas.` }, 400);

  const monto = cantidad * precio(env);
  const res = await insertarReserva(env, { funcion, nombre, email, telefono, cantidad, monto, estado: 'pendiente', origen: 'web' });
  if (!res.ok) return json({ error: res.error }, 409);

  const f = await env.DB.prepare('SELECT etiqueta FROM funciones WHERE id = ?').bind(funcion).first();
  const link = `${new URL(req.url).origin}/?reserva=${res.codigo}&email=${encodeURIComponent(email)}#reservar`;
  const reserva = { codigo: res.codigo, nombre, email, cantidad, monto, funcion: f.etiqueta, link };
  ctx.waitUntil(Promise.all([
    enviarMail(env, email, nombre, `Tu reserva ${res.codigo} – Plot Twist`, mailReservaRecibida(env, reserva)),
    enviarMail(env, v(env, 'ADMIN_EMAIL'), 'Producción', `Nueva reserva ${res.codigo} · ${cantidad} entrada(s) · ${f.etiqueta}`,
      mailAviso(`Nueva reserva de <b>${esc(nombre)}</b>`, reserva, telefono)),
  ]));
  delete reserva.link;
  return json({ ...reserva, horas: HORAS_RESERVA, alias: v(env, 'ALIAS'), banco: v(env, 'BANCO'), titular: v(env, 'TITULAR') });
}

// Inserta solo si hay lugar (en una única operación, así nunca se sobrevende).
async function insertarReserva(env, d) {
  for (let intento = 0; intento < 5; intento++) {
    const codigo = generarCodigo();
    try {
      const out = await env.DB.prepare(
        `INSERT INTO reservas (codigo, funcion_id, nombre, email, telefono, cantidad, monto, estado, origen, notas, creada, actualizada)
         SELECT ?1, f.id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now'), datetime('now')
         FROM funciones f
         WHERE f.id = ?10 ${d.origen === 'web' ? "AND f.abierta = 1 AND datetime('now') < f.cierre" : ''}
           AND f.cupo - ${OCUPADAS} >= ?5`
      ).bind(codigo, d.nombre, d.email || null, d.telefono || null, d.cantidad, d.monto, d.estado, d.origen, d.notas || null, d.funcion).run();
      if (out.meta.changes === 1) return { ok: true, codigo, id: out.meta.last_row_id };
      const f = await env.DB.prepare(`SELECT f.cupo - ${OCUPADAS} AS disp, f.abierta, f.cierre FROM funciones f WHERE f.id = ?`).bind(d.funcion).first();
      if (!f) return { ok: false, error: 'Función inexistente.' };
      if (f.disp <= 0) return { ok: false, error: 'Lo sentimos, las localidades para esta función están agotadas.' };
      if (f.disp < d.cantidad) return { ok: false, error: `Solo quedan ${f.disp} localidades para esta función.` };
      return { ok: false, error: 'Las reservas online para esta función están cerradas.' };
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e; // código repetido: probamos otro
    }
  }
  throw new Error('No se pudo generar un código único');
}

async function consultarReserva(env, codigo, email) {
  const r = await env.DB.prepare(
    `SELECT r.codigo, r.nombre, r.cantidad, r.monto, r.estado, r.creada, r.email, f.etiqueta AS funcion,
            (r.comprobante IS NOT NULL) AS tiene_comprobante
     FROM reservas r JOIN funciones f ON f.id = r.funcion_id WHERE r.codigo = ?`
  ).bind(codigo).first();
  if (!r || !email || (r.email || '').toLowerCase() !== email.trim().toLowerCase()) {
    return json({ error: 'No encontramos una reserva con ese código y email.' }, 404);
  }
  delete r.email;
  r.estado = estadoReal(r);
  return json({ ...r, alias: v(env, 'ALIAS'), banco: v(env, 'BANCO'), titular: v(env, 'TITULAR'), horas: HORAS_RESERVA });
}

async function subirComprobante(req, env, ctx, codigo) {
  const b = await leerJSON(req);
  if (!b) return json({ error: 'Datos inválidos' }, 400);
  const email = limpiar(b.email, 120).toLowerCase();
  const archivo = String(b.archivo || '');
  const tipo = (archivo.match(/^data:([\w/+.-]+);base64,/) || [])[1];
  if (!tipo || !/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(tipo)) {
    return json({ error: 'El comprobante tiene que ser una imagen o un PDF.' }, 400);
  }
  if (archivo.length > MAX_COMPROBANTE) return json({ error: 'El archivo es muy pesado. Probá con una captura de pantalla.' }, 400);

  // Si la reserva ya venció (más de 24 h), solo se acepta si todavía hay lugar.
  const out = await env.DB.prepare(
    `UPDATE reservas SET comprobante = ?1, comprobante_tipo = ?2, estado = 'comprobante', actualizada = datetime('now')
     WHERE codigo = ?3 AND lower(email) = ?4 AND (
       estado = 'comprobante'
       OR (estado = 'pendiente' AND (
         creada > datetime('now','-${HORAS_RESERVA} hours')
         OR (SELECT f.cupo - ${OCUPADAS} FROM funciones f WHERE f.id = reservas.funcion_id) >= cantidad
       ))
     )`
  ).bind(archivo, tipo, codigo, email).run();

  if (out.meta.changes !== 1) {
    const r = await env.DB.prepare('SELECT estado, email FROM reservas WHERE codigo = ?').bind(codigo).first();
    if (!r || (r.email || '').toLowerCase() !== email) return json({ error: 'No encontramos una reserva con ese código y email.' }, 404);
    if (r.estado === 'pagada') return json({ error: 'Esta reserva ya está pagada y confirmada.' }, 409);
    if (r.estado === 'cancelada') return json({ error: 'Esta reserva fue cancelada. Escribinos si creés que es un error.' }, 409);
    return json({ error: 'Tu reserva venció y ya no quedan localidades suficientes. Escribinos a elimigli@gmail.com.' }, 409);
  }

  const r = await env.DB.prepare(
    'SELECT r.*, f.etiqueta AS funcion FROM reservas r JOIN funciones f ON f.id = r.funcion_id WHERE r.codigo = ?'
  ).bind(codigo).first();
  ctx.waitUntil(enviarMail(env, v(env, 'ADMIN_EMAIL'), 'Producción', `Comprobante recibido · ${codigo} · ${r.nombre}`,
    mailAviso(`<b>${esc(r.nombre)}</b> envió el comprobante. Entrá al panel para revisarlo y confirmar.`, r, r.telefono)));
  return json({ ok: true, estado: 'comprobante' });
}

// ================= Admin =================

async function autorizado(req, env) {
  const clave = req.headers.get('x-admin-key') || '';
  if (!env.ADMIN_PASSWORD || !clave) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(clave)),
    crypto.subtle.digest('SHA-256', enc.encode(env.ADMIN_PASSWORD)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function resumenAdmin(env) {
  const [funciones, reservas] = await Promise.all([
    env.DB.prepare(
      `SELECT f.*, ${OCUPADAS} AS ocupadas,
        COALESCE((SELECT SUM(cantidad) FROM reservas r WHERE r.funcion_id = f.id AND r.estado = 'pagada'), 0) AS pagadas,
        COALESCE((SELECT SUM(cantidad) FROM reservas r WHERE r.funcion_id = f.id AND r.estado = 'comprobante'), 0) AS a_revisar,
        COALESCE((SELECT SUM(cantidad) FROM reservas r WHERE r.funcion_id = f.id AND r.estado = 'pendiente'
                  AND r.creada > datetime('now','-${HORAS_RESERVA} hours')), 0) AS pendientes
       FROM funciones f ORDER BY f.orden`
    ).all(),
    env.DB.prepare(
      `SELECT id, codigo, funcion_id, nombre, email, telefono, cantidad, monto, estado, origen, notas, creada, actualizada,
              (comprobante IS NOT NULL) AS tiene_comprobante
       FROM reservas ORDER BY id DESC`
    ).all(),
  ]);
  return json({
    funciones: funciones.results.map((f) => ({ ...f, disponibles: f.cupo - f.ocupadas })),
    reservas: reservas.results.map((r) => ({ ...r, estado: estadoReal(r) })),
    precio: precio(env),
    mails: !!env.BREVO_API_KEY,
  });
}

async function verComprobante(env, id) {
  const r = await env.DB.prepare('SELECT comprobante FROM reservas WHERE id = ?').bind(id).first();
  if (!r || !r.comprobante) return json({ error: 'Sin comprobante' }, 404);
  const [, tipo, datos] = r.comprobante.match(/^data:([^;]+);base64,(.*)$/s);
  const bytes = Uint8Array.from(atob(datos), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { 'content-type': tipo, 'cache-control': 'no-store' } });
}

async function actualizarReserva(req, env, ctx, id) {
  const b = (await leerJSON(req)) || {};
  const r = await env.DB.prepare(
    'SELECT r.*, f.etiqueta AS funcion FROM reservas r JOIN funciones f ON f.id = r.funcion_id WHERE r.id = ?'
  ).bind(id).first();
  if (!r) return json({ error: 'Reserva inexistente' }, 404);

  if (b.notas !== undefined) {
    await env.DB.prepare("UPDATE reservas SET notas = ?, actualizada = datetime('now') WHERE id = ?").bind(limpiar(b.notas, 500), id).run();
  }
  if (b.estado) {
    if (!['pendiente', 'pagada', 'cancelada'].includes(b.estado)) return json({ error: 'Estado inválido' }, 400);
    // "pendiente" reinicia el plazo de 24 h; si había comprobante, vuelve a "comprobante".
    const nuevo = b.estado === 'pendiente' && r.comprobante ? 'comprobante' : b.estado;
    await env.DB.prepare(
      `UPDATE reservas SET estado = ?, actualizada = datetime('now') ${b.estado === 'pendiente' ? ", creada = datetime('now')" : ''} WHERE id = ?`
    ).bind(nuevo, id).run();
    if (nuevo === 'pagada' && r.estado !== 'pagada' && r.email && b.avisar !== false) {
      ctx.waitUntil(enviarMail(env, r.email, r.nombre, `Pago confirmado · Reserva ${r.codigo} – Plot Twist`, mailPagoConfirmado(r)));
    }
    if (nuevo === 'cancelada' && r.estado !== 'cancelada' && r.email && b.avisar === true) {
      ctx.waitUntil(enviarMail(env, r.email, r.nombre, `Reserva ${r.codigo} cancelada – Plot Twist`, mailCancelada(r)));
    }
  }
  return json({ ok: true });
}

async function reservaManual(req, env, ctx) {
  const b = (await leerJSON(req)) || {};
  const cantidad = parseInt(b.cantidad, 10);
  if (!(cantidad >= 1 && cantidad <= 200)) return json({ error: 'Cantidad inválida' }, 400);
  const nombre = limpiar(b.nombre, 80) || 'Venta manual';
  const email = limpiar(b.email, 120).toLowerCase();
  const estado = b.estado === 'pendiente' ? 'pendiente' : 'pagada';
  const monto = b.monto !== undefined && b.monto !== '' ? Math.max(0, parseInt(b.monto, 10) || 0) : cantidad * precio(env);
  const res = await insertarReserva(env, {
    funcion: limpiar(b.funcion_id, 20), nombre, email, telefono: limpiar(b.telefono, 30),
    cantidad, monto, estado, origen: 'manual', notas: limpiar(b.notas, 500),
  });
  if (!res.ok) return json({ error: res.error }, 409);
  if (estado === 'pagada' && email && b.avisar) {
    const f = await env.DB.prepare('SELECT etiqueta FROM funciones WHERE id = ?').bind(b.funcion_id).first();
    ctx.waitUntil(enviarMail(env, email, nombre, `Reserva confirmada ${res.codigo} – Plot Twist`,
      mailPagoConfirmado({ codigo: res.codigo, nombre, cantidad, monto, funcion: f.etiqueta })));
  }
  return json({ ok: true, codigo: res.codigo });
}

async function actualizarFuncion(req, env, id) {
  const b = (await leerJSON(req)) || {};
  const sets = [], vals = [];
  if (b.cupo !== undefined) {
    const c = parseInt(b.cupo, 10);
    if (!(c >= 0 && c <= 1000)) return json({ error: 'Cupo inválido' }, 400);
    sets.push('cupo = ?'); vals.push(c);
  }
  if (b.abierta !== undefined) { sets.push('abierta = ?'); vals.push(b.abierta ? 1 : 0); }
  if (!sets.length) return json({ error: 'Nada para cambiar' }, 400);
  await env.DB.prepare(`UPDATE funciones SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
  return json({ ok: true });
}

// ================= Mails (Brevo) =================

async function enviarMail(env, para, nombre, asunto, html) {
  if (!env.BREVO_API_KEY || !para) return;
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: v(env, 'REMITENTE_NOMBRE'), email: v(env, 'REMITENTE_EMAIL') },
        replyTo: { email: v(env, 'ADMIN_EMAIL') },
        to: [{ email: para, name: nombre || para }],
        subject: asunto,
        htmlContent: html,
      }),
    });
    if (!r.ok) console.error('Brevo', r.status, await r.text());
  } catch (e) { console.error('Brevo', e); }
}

const plantilla = (titulo, cuerpo) => `<!doctype html><html><body style="margin:0;background:#f4efe6;font-family:Georgia,serif;color:#1b1712">
<div style="max-width:560px;margin:0 auto;padding:28px 18px">
<div style="background:#14110d;color:#e8c97a;padding:22px 24px;border-radius:12px 12px 0 0">
<div style="font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#bfb6a5">Grupo Clandestino presenta</div>
<div style="font-size:26px;margin-top:6px">Plot Twist <span style="font-style:italic;color:#fff">y el zapato perdido</span></div></div>
<div style="background:#fff;padding:24px;border-radius:0 0 12px 12px;font-family:Arial,sans-serif;font-size:15px;line-height:1.55">
<h2 style="font-family:Georgia,serif;margin:0 0 12px">${titulo}</h2>${cuerpo}
<p style="color:#7a7266;font-size:13px;margin-top:24px">Sala Cortázar · Paseo La Plaza · Av. Corrientes 1660<br>Ubicación libre: las butacas se ocupan por orden de llegada.<br>Consultas: respondé este mail o escribí a elimigli@gmail.com</p>
</div></div></body></html>`;

const tablaReserva = (r) => `<table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:15px">
<tr><td style="padding:6px 0;color:#7a7266">Código</td><td style="text-align:right"><b style="font-size:18px;letter-spacing:2px">${r.codigo}</b></td></tr>
<tr><td style="padding:6px 0;color:#7a7266">Función</td><td style="text-align:right">${esc(r.funcion)}</td></tr>
<tr><td style="padding:6px 0;color:#7a7266">Entradas</td><td style="text-align:right">${r.cantidad}</td></tr>
<tr><td style="padding:6px 0;color:#7a7266">Total</td><td style="text-align:right"><b>${pesos(r.monto)}</b></td></tr></table>`;

function mailReservaRecibida(env, r) {
  return plantilla(`¡Hola ${esc(r.nombre.split(' ')[0])}! Recibimos tu reserva`, `${tablaReserva(r)}
<div style="background:#faf5ea;border:1px solid #e8dcc0;border-radius:10px;padding:14px 16px;margin:16px 0">
<b>Para confirmarla, transferí ${pesos(r.monto)} a:</b><br>
Alias: <b>${esc(v(env, 'ALIAS'))}</b><br>Banco: ${esc(v(env, 'BANCO'))}<br>Titular: ${esc(v(env, 'TITULAR'))}</div>
<p style="text-align:center;margin:20px 0"><a href="${esc(r.link)}" style="background:#c9a65a;color:#1b1408;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Subir comprobante</a></p>
<p>También podés hacerlo desde la página, en <i>Consultar mi reserva</i>, con tu código <b>${r.codigo}</b> y este email.
Tenés <b>${HORAS_RESERVA} horas</b>; pasado ese plazo las localidades pueden liberarse.</p>
<p>Cuando verifiquemos el pago te llega otro mail con la confirmación.</p>`);
}

const mailPagoConfirmado = (r) => plantilla('¡Pago confirmado! Tu reserva está lista 🎭', `${tablaReserva(r)}
<p>Presentá tu código <b>${r.codigo}</b> o tu nombre en la boletería de la sala el día de la función.
Te recomendamos llegar con anticipación: la ubicación es libre.</p><p>¡Nos vemos en el teatro!</p>`);

const mailCancelada = (r) => plantilla('Tu reserva fue cancelada', `${tablaReserva(r)}
<p>Si creés que es un error o ya hiciste la transferencia, respondé este mail y lo resolvemos.</p>`);

const mailAviso = (intro, r, tel) => plantilla('Aviso de reservas', `<p>${intro}</p>${tablaReserva(r)}
<p>Email: ${esc(r.email || '-')}<br>WhatsApp: ${esc(tel || '-')}</p><p>Revisalo en el panel: <b>/admin</b></p>`);

// ================= Utilidades =================

function estadoReal(r) {
  if (r.estado !== 'pendiente') return r.estado;
  const creada = new Date(r.creada.replace(' ', 'T') + 'Z').getTime();
  return Date.now() - creada > HORAS_RESERVA * 3600e3 ? 'vencida' : 'pendiente';
}
const precio = (env) => parseInt(v(env, 'PRECIO'), 10);
const pesos = (n) => '$' + Number(n).toLocaleString('es-AR');
const limpiar = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function generarCodigo() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const n = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(n, (x) => abc[x % abc.length]).join('');
}
async function leerJSON(req) { try { return await req.json(); } catch { return null; } }
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}


// ===== Páginas (no hace falta tocar nada de acá para abajo) =====
const PAGINA_INICIO = "<!doctype html>\n<html lang=\"es\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Plot Twist y el zapato perdido · Reservas</title>\n<meta name=\"description\" content=\"Plot Twist y el zapato perdido, de Eliana Migliarini. Martes 8 y 15 de diciembre, 20 h, Sala Cortázar, Paseo La Plaza. Reservá tus entradas.\">\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\"><link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>\n<link href=\"https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=Inter:wght@400;500;600&display=swap\" rel=\"stylesheet\">\n<style>\n:root{--bg:#0f0d0a;--panel:#1a1611;--panel2:#231e17;--line:#3a3127;--gold:#e2c27a;--gold2:#b8954a;--silver:#d9dde2;--txt:#efe9df;--mut:#a89f90;--ok:#7ccf8e;--warn:#f0b65a;--err:#ff8a7a}\n*{box-sizing:border-box}html{scroll-behavior:smooth}\nbody{margin:0;background:var(--bg);color:var(--txt);font:16px/1.6 Inter,system-ui,sans-serif}\na{color:var(--gold)}\n.wrap{max-width:980px;margin:0 auto;padding:0 20px}\nheader.hero{position:relative;overflow:hidden;border-bottom:1px solid var(--line);background:radial-gradient(1200px 500px at 70% -10%,#3a2b14 0,transparent 60%),radial-gradient(700px 400px at 0% 100%,#1e2430 0,transparent 60%)}\n.hero .wrap{display:grid;grid-template-columns:1.1fr .9fr;gap:40px;align-items:center;padding-top:56px;padding-bottom:56px}\n.kicker{font-size:12px;letter-spacing:.28em;text-transform:uppercase;color:var(--mut)}\nh1{font-family:\"Playfair Display\",serif;font-weight:700;font-size:clamp(44px,8vw,78px);line-height:.98;margin:12px 0 6px;background:linear-gradient(180deg,#f6e3ae,var(--gold2));-webkit-background-clip:text;background-clip:text;color:transparent}\nh1 em{display:block;font-weight:500;font-size:.5em;color:var(--silver);-webkit-text-fill-color:var(--silver);margin-top:8px}\n.byline{color:var(--mut);margin:14px 0 24px}\n.datos{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:28px}\n.chip{border:1px solid var(--line);background:#16130fcc;border-radius:999px;padding:7px 14px;font-size:14px}\n.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:12px;padding:14px 22px;font:600 16px Inter,sans-serif;cursor:pointer;text-decoration:none;transition:transform .15s,opacity .15s}\n.btn:active{transform:scale(.98)}.btn[disabled]{opacity:.5;cursor:not-allowed}\n.btn-gold{background:linear-gradient(180deg,#f0d48f,var(--gold2));color:#1b1408}\n.btn-ghost{background:transparent;border:1px solid var(--line);color:var(--txt)}\n.afiche{position:relative;aspect-ratio:3/4;border-radius:18px;overflow:hidden;border:1px solid var(--line);box-shadow:0 30px 80px #000a;background:linear-gradient(160deg,#2b2216,#121417)}\n.afiche img{width:100%;height:100%;object-fit:cover;display:block}\n.afiche .ph{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:flex-end;padding:26px;font-family:\"Playfair Display\",serif;font-size:30px;line-height:1.1;color:var(--gold)}\n.afiche .ph small{font:12px Inter;letter-spacing:.25em;text-transform:uppercase;color:var(--mut);margin-bottom:8px}\nsection{padding:64px 0;border-bottom:1px solid var(--line)}\nh2{font-family:\"Playfair Display\",serif;font-size:clamp(30px,5vw,42px);margin:0 0 8px;color:var(--gold)}\n.lead{color:var(--mut);margin:0 0 28px}\n.card{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:24px}\n.funciones{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:22px}\n.fn{position:relative;text-align:left;background:var(--panel2);border:1.5px solid var(--line);border-radius:14px;padding:16px 18px;color:var(--txt);cursor:pointer;font:inherit}\n.fn b{display:block;font-family:\"Playfair Display\",serif;font-size:20px;font-weight:500}\n.fn span{font-size:14px;color:var(--mut)}\n.fn.sel{border-color:var(--gold);box-shadow:0 0 0 3px #e2c27a22}\n.fn[disabled]{opacity:.45;cursor:not-allowed}\n.fn .quedan{color:var(--ok)}.fn .pocas{color:var(--warn)}.fn .agot{color:var(--err)}\nlabel{display:block;font-size:14px;color:var(--mut);margin:0 0 6px}\n.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}\n.campo{margin-bottom:16px}\ninput,textarea{width:100%;background:#0d0b09;border:1px solid var(--line);border-radius:10px;padding:13px 14px;color:var(--txt);font:16px Inter,sans-serif}\ninput:focus{outline:2px solid var(--gold2);border-color:transparent}\n.contador{display:flex;align-items:center;gap:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;width:max-content}\n.contador button{width:48px;height:48px;background:var(--panel2);border:0;color:var(--gold);font-size:22px;cursor:pointer}\n.contador output{width:56px;text-align:center;font-size:20px;font-weight:600}\n.total{display:flex;justify-content:space-between;align-items:baseline;border-top:1px dashed var(--line);margin-top:8px;padding-top:16px}\n.total b{font-family:\"Playfair Display\",serif;font-size:30px;color:var(--gold)}\n.nota{font-size:13px;color:var(--mut)}\n.msg{border-radius:10px;padding:12px 14px;margin:14px 0 0;font-size:15px}\n.msg.err{background:#3a1713;color:#ffc3b8;border:1px solid #6b2a20}\n.msg.ok{background:#14301c;color:#bdf0c8;border:1px solid #275a35}\n.pasos{counter-reset:p;list-style:none;padding:0;margin:0 0 6px;display:grid;grid-template-columns:repeat(4,1fr);gap:12px}\n.pasos li{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px;font-size:14px;color:var(--mut)}\n.pasos li::before{counter-increment:p;content:counter(p);display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--gold);color:#1b1408;font-weight:700;margin-bottom:8px}\n.banco{background:#0d0b09;border:1px solid var(--gold2);border-radius:14px;padding:16px 18px;margin:16px 0}\n.banco .row{display:flex;justify-content:space-between;gap:10px;padding:5px 0;align-items:center}\n.banco .row span{color:var(--mut)}\n.alias{font-family:ui-monospace,Menlo,monospace;font-size:17px;font-weight:700;color:var(--gold);white-space:nowrap}\n.copiar{background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer;margin-left:8px}\n.codigo{font-family:ui-monospace,Menlo,monospace;font-size:34px;letter-spacing:.2em;color:var(--gold)}\n.estado{display:inline-block;border-radius:999px;padding:4px 12px;font-size:13px;font-weight:600}\n.e-pendiente{background:#3b2e12;color:var(--warn)}.e-comprobante{background:#13283b;color:#8cc6ff}.e-pagada{background:#14301c;color:var(--ok)}.e-cancelada,.e-vencida{background:#3a1713;color:var(--err)}\n.drop{display:block;border:1.5px dashed var(--gold2);border-radius:14px;padding:22px;text-align:center;cursor:pointer;color:var(--mut)}\n.drop input{display:none}.drop b{color:var(--gold)}\n.preview{max-width:220px;max-height:260px;border-radius:10px;margin:12px auto 0;display:block}\n.sinopsis{display:grid;grid-template-columns:1fr 1fr;gap:40px;align-items:start}\nblockquote{margin:0;font-family:\"Playfair Display\",serif;font-style:italic;font-size:28px;line-height:1.3;color:var(--silver);border-left:3px solid var(--gold);padding-left:20px}\n.elenco{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}\n.elenco div{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 14px;font-size:15px}\n.equipo{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:18px}\n.equipo dt{font-size:12px;letter-spacing:.15em;text-transform:uppercase;color:var(--mut)}\n.equipo dd{margin:4px 0 0;font-family:\"Playfair Display\",serif;font-size:19px}\nfooter{padding:40px 0 60px;color:var(--mut);font-size:14px;text-align:center}\n.hp{position:absolute;left:-9999px}\n.oculto{display:none!important}\n.tabs{display:flex;gap:8px;margin-bottom:18px}\n.tabs button{flex:1}\n@media (max-width:760px){\n  .hero .wrap{grid-template-columns:1fr;padding-top:32px;gap:26px}.afiche{max-width:340px;margin:0 auto;order:-1}\n  .grid2,.funciones,.sinopsis{grid-template-columns:1fr}.pasos{grid-template-columns:1fr 1fr}\n  .card{padding:18px}section{padding:48px 0}\n}\n</style>\n</head>\n<body>\n\n<header class=\"hero\">\n  <div class=\"wrap\">\n    <div>\n      <div class=\"kicker\">Grupo Clandestino · Escuela de actuación EM n°85</div>\n      <h1>Plot Twist<em>y el zapato perdido</em></h1>\n      <p class=\"byline\">Dramaturgia y dirección: <b>Eliana Migliarini</b></p>\n      <div class=\"datos\">\n        <span class=\"chip\">📅 Martes 8 y 15 de diciembre</span>\n        <span class=\"chip\">🕗 20 h</span>\n        <span class=\"chip\">📍 Sala Cortázar · Paseo La Plaza</span>\n      </div>\n      <a class=\"btn btn-gold\" href=\"#reservar\">Reservar entradas</a>\n    </div>\n    <div class=\"afiche\">\n      <img src=\"afiche.jpg\" alt=\"Afiche de Plot Twist y el zapato perdido\" onerror=\"this.remove()\">\n      <div class=\"ph\"><small>Afiche</small>Plot Twist<br><i style=\"color:var(--silver)\">y el zapato perdido</i></div>\n    </div>\n  </div>\n</header>\n\n<section id=\"reservar\">\n  <div class=\"wrap\">\n    <h2>Reservá tu entrada</h2>\n    <p class=\"lead\">Entrada general <b id=\"precioTxt\">$20.000</b>. Ubicación libre: las butacas no están numeradas y se ocupan por orden de llegada. Hasta <span id=\"maxTxt\">6</span> entradas por reserva.</p>\n\n    <ol class=\"pasos\">\n      <li>Elegí función y cantidad</li>\n      <li>Completá tus datos</li>\n      <li>Transferí el total</li>\n      <li>Subí el comprobante y esperá la confirmación por mail</li>\n    </ol>\n\n    <div class=\"tabs\" style=\"margin-top:22px\">\n      <button class=\"btn btn-gold\" id=\"tabNueva\" type=\"button\">Nueva reserva</button>\n      <button class=\"btn btn-ghost\" id=\"tabConsultar\" type=\"button\">Consultar mi reserva / subir comprobante</button>\n    </div>\n\n    <!-- Paso 1 y 2: formulario -->\n    <form class=\"card\" id=\"form\" novalidate>\n      <label>Función</label>\n      <div class=\"funciones\" id=\"funciones\"><div class=\"nota\">Cargando funciones…</div></div>\n\n      <div class=\"campo\">\n        <label>Cantidad de entradas</label>\n        <div class=\"contador\">\n          <button type=\"button\" id=\"menos\" aria-label=\"Menos\">−</button>\n          <output id=\"cant\">1</output>\n          <button type=\"button\" id=\"mas\" aria-label=\"Más\">+</button>\n        </div>\n      </div>\n\n      <div class=\"campo\"><label for=\"nombre\">Nombre y apellido *</label><input id=\"nombre\" autocomplete=\"name\" required maxlength=\"80\"></div>\n      <div class=\"grid2\">\n        <div class=\"campo\"><label for=\"email\">Email * <span class=\"nota\">(te llega la confirmación)</span></label><input id=\"email\" type=\"email\" autocomplete=\"email\" required maxlength=\"120\"></div>\n        <div class=\"campo\"><label for=\"tel\">WhatsApp *</label><input id=\"tel\" type=\"tel\" autocomplete=\"tel\" placeholder=\"11 2345 6789\" required maxlength=\"30\"></div>\n      </div>\n      <input class=\"hp\" id=\"web\" tabindex=\"-1\" autocomplete=\"off\" aria-hidden=\"true\">\n\n      <div class=\"total\"><span>Total a transferir</span><b id=\"total\">$20.000</b></div>\n      <div id=\"formMsg\"></div>\n      <button class=\"btn btn-gold\" id=\"enviar\" style=\"width:100%;margin-top:18px\" type=\"submit\">Reservar</button>\n      <p class=\"nota\" style=\"text-align:center;margin:12px 0 0\">La reserva se confirma recién cuando verificamos tu transferencia.</p>\n    </form>\n\n    <!-- Consultar -->\n    <form class=\"card oculto\" id=\"consulta\" novalidate>\n      <div class=\"grid2\">\n        <div class=\"campo\"><label for=\"cCodigo\">Código de reserva</label><input id=\"cCodigo\" maxlength=\"6\" style=\"text-transform:uppercase;letter-spacing:.15em\" placeholder=\"ABC123\"></div>\n        <div class=\"campo\"><label for=\"cEmail\">Email con el que reservaste</label><input id=\"cEmail\" type=\"email\"></div>\n      </div>\n      <button class=\"btn btn-gold\" style=\"width:100%\" type=\"submit\">Buscar reserva</button>\n      <div id=\"consultaMsg\"></div>\n    </form>\n\n    <!-- Paso 3 y 4: reserva creada -->\n    <div class=\"card oculto\" id=\"resultado\"></div>\n  </div>\n</section>\n\n<section>\n  <div class=\"wrap sinopsis\">\n    <div>\n      <h2>Sinopsis</h2>\n      <p>Los zapatos que elegimos dicen mucho más de lo que creemos: hablan de quiénes somos y de quiénes queremos ser. En esta historia, un zapato perdido puede ser el giro que lo cambia todo.</p>\n    </div>\n    <blockquote>“Dime qué zapatos usas y te diré quién eres o quién quieres ser.”<br><small style=\"font:14px Inter;color:var(--mut);font-style:normal\">— Eliana Migliarini</small></blockquote>\n  </div>\n</section>\n\n<section>\n  <div class=\"wrap\">\n    <h2>Elenco</h2>\n    <p class=\"lead\">Algunos personajes tienen dos intérpretes que alternan según la función.</p>\n    <div class=\"elenco\">\n      <div>Luca Tiseira · Marcos Pichellini</div>\n      <div>Lucas Agapito · Rony Lopez</div>\n      <div>Johanna Escobar · Vicky Panisa · Trini Parsa</div>\n      <div>Génesis Poleo · Milly Calcaterra · Carmela Gomez</div>\n      <div>Juan Cruz Rodriguez Paulino · Benjamin Lopez</div>\n      <div>Amelie Garces Gonzalez · Matilda Balabolla · Ema Lopez</div>\n      <div>Agustín Del Cerro · Simon Dellacampaign</div>\n    </div>\n  </div>\n</section>\n\n<section>\n  <div class=\"wrap\">\n    <h2>Equipo</h2>\n    <dl class=\"equipo\">\n      <div><dt>Dramaturgia y dirección</dt><dd>Eliana Migliarini</dd></div>\n      <div><dt>Diseño de luces</dt><dd>Eliana Migliarini</dd></div>\n      <div><dt>Diseño de marketing</dt><dd>Johanna Escobar</dd></div>\n      <div><dt>Asistencia de producción</dt><dd>Luca Tiseira, Johanna Escobar, Génesis Poleo</dd></div>\n      <div><dt>Asistencia de dirección</dt><dd>Luca Tiseira</dd></div>\n    </dl>\n  </div>\n</section>\n\n<footer>\n  <div class=\"wrap\">\n    Sala Cortázar · Paseo La Plaza · Av. Corrientes 1660, CABA<br>\n    <a href=\"mailto:elimigli@gmail.com\">elimigli@gmail.com</a> · <a href=\"https://instagram.com/elianamigliarini\" target=\"_blank\" rel=\"noopener\">@elianamigliarini</a>\n  </div>\n</footer>\n\n<script>\nconst $ = (s) => document.querySelector(s);\nconst pesos = (n) => '$' + Number(n).toLocaleString('es-AR');\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nlet cfg = { precio: 20000, max: 6 }, funciones = [], sel = null, cant = 1;\n\nasync function api(url, opts = {}) {\n  const r = await fetch(url, { headers: { 'content-type': 'application/json' }, ...opts });\n  const d = await r.json().catch(() => ({}));\n  if (!r.ok) throw new Error(d.error || 'Error de conexión');\n  return d;\n}\nfunction msg(el, texto, tipo = 'err') { $(el).innerHTML = texto ? `<div class=\"msg ${tipo}\">${texto}</div>` : ''; }\n\nasync function cargar() {\n  try {\n    [cfg, funciones] = await Promise.all([api('/api/config'), api('/api/funciones')]);\n    $('#precioTxt').textContent = pesos(cfg.precio); $('#maxTxt').textContent = cfg.max;\n    if (sel && !funciones.find((f) => f.id === sel && f.abierta)) sel = null;\n    if (!sel) sel = (funciones.find((f) => f.abierta) || {}).id || null;\n    pintarFunciones(); actualizar();\n  } catch (e) { $('#funciones').innerHTML = `<div class=\"msg err\">No pudimos cargar las funciones. Recargá la página.</div>`; }\n}\nfunction pintarFunciones() {\n  $('#funciones').innerHTML = funciones.map((f) => {\n    const txt = !f.abierta ? (f.disponibles === 0 ? '<span class=\"agot\">Agotada</span>' : '<span class=\"agot\">Reservas cerradas</span>')\n      : f.disponibles <= 15 ? `<span class=\"pocas\">¡Últimas ${f.disponibles} localidades!</span>` : `<span class=\"quedan\">Quedan ${f.disponibles} localidades</span>`;\n    return `<button type=\"button\" class=\"fn ${f.id === sel ? 'sel' : ''}\" data-id=\"${f.id}\" ${f.abierta ? '' : 'disabled'}><b>${esc(f.etiqueta)}</b>${txt}</button>`;\n  }).join('');\n  document.querySelectorAll('.fn').forEach((b) => b.onclick = () => { sel = b.dataset.id; pintarFunciones(); actualizar(); });\n}\nfunction actualizar() {\n  const f = funciones.find((x) => x.id === sel);\n  const tope = Math.min(cfg.max, f ? f.disponibles : cfg.max);\n  if (cant > tope) cant = Math.max(1, tope);\n  $('#cant').textContent = cant;\n  $('#total').textContent = pesos(cant * cfg.precio);\n  $('#enviar').disabled = !f;\n  $('#enviar').textContent = f ? `Reservar ${cant} entrada${cant > 1 ? 's' : ''}` : 'No hay funciones disponibles';\n}\n$('#menos').onclick = () => { if (cant > 1) cant--; actualizar(); };\n$('#mas').onclick = () => { const f = funciones.find((x) => x.id === sel); if (cant < Math.min(cfg.max, f ? f.disponibles : cfg.max)) cant++; actualizar(); };\n\n$('#form').onsubmit = async (e) => {\n  e.preventDefault(); msg('#formMsg', '');\n  const datos = { funcion_id: sel, cantidad: cant, nombre: $('#nombre').value, email: $('#email').value, telefono: $('#tel').value, web: $('#web').value };\n  if (datos.nombre.trim().length < 3) return msg('#formMsg', 'Ingresá tu nombre y apellido.');\n  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(datos.email.trim())) return msg('#formMsg', 'Ingresá un email válido.');\n  if (datos.telefono.replace(/\\D/g, '').length < 8) return msg('#formMsg', 'Ingresá tu número de WhatsApp.');\n  $('#enviar').disabled = true; $('#enviar').textContent = 'Reservando…';\n  try {\n    const r = await api('/api/reservas', { method: 'POST', body: JSON.stringify(datos) });\n    guardar(r.codigo, datos.email.trim());\n    mostrarReserva({ ...r, estado: 'pendiente', tiene_comprobante: 0 }, datos.email.trim());\n  } catch (err) { msg('#formMsg', esc(err.message)); cargar(); }\n  finally { actualizar(); }\n};\n\nfunction guardar(codigo, email) { try { localStorage.setItem('pt_reserva', JSON.stringify({ codigo, email })); } catch {} }\n\nconst ESTADOS = {\n  pendiente: ['Esperando transferencia', 'Transferí el total y subí el comprobante acá abajo.'],\n  comprobante: ['Comprobante recibido · en revisión', 'Ya tenemos tu comprobante. Cuando verifiquemos el pago te llega la confirmación por mail.'],\n  pagada: ['Pago confirmado ✓', '¡Listo! Tu reserva está confirmada. Presentá tu código o tu nombre en la boletería.'],\n  vencida: ['Reserva vencida', 'Pasaron más de 24 h sin comprobante. Si ya transferiste, subilo igual: lo aceptamos si todavía quedan localidades.'],\n  cancelada: ['Reserva cancelada', 'Si creés que es un error escribinos a elimigli@gmail.com.'],\n};\n\nfunction mostrarReserva(r, email) {\n  $('#form').classList.add('oculto'); $('#consulta').classList.add('oculto');\n  const [titulo, texto] = ESTADOS[r.estado] || ['', ''];\n  const puedeSubir = ['pendiente', 'comprobante', 'vencida'].includes(r.estado);\n  const verBanco = ['pendiente', 'vencida'].includes(r.estado);\n  $('#resultado').classList.remove('oculto');\n  $('#resultado').innerHTML = `\n    <div class=\"nota\">Tu código de reserva</div>\n    <div class=\"codigo\">${r.codigo}</div>\n    <p style=\"margin:6px 0 14px\"><span class=\"estado e-${r.estado}\">${titulo}</span></p>\n    <p style=\"margin:0\">${esc(r.nombre)} · <b>${r.cantidad}</b> entrada${r.cantidad > 1 ? 's' : ''} · ${esc(r.funcion)}</p>\n    <p class=\"nota\" style=\"margin:4px 0 0\">${texto}</p>\n    ${verBanco ? `\n    <div class=\"banco\">\n      <div class=\"row\"><span>Total</span><b style=\"font-size:22px;color:var(--gold)\">${pesos(r.monto)}</b></div>\n      <div class=\"row\"><span>Alias</span><div style=\"display:flex;align-items:center;flex-wrap:nowrap\"><span class=\"alias\">${esc(r.alias)}</span><button class=\"copiar\" data-copiar=\"${esc(r.alias)}\">Copiar</button></div></div>\n      <div class=\"row\"><span>Banco</span><b>${esc(r.banco)}</b></div>\n      <div class=\"row\"><span>Titular</span><b>${esc(r.titular)}</b></div>\n    </div>\n    <p class=\"nota\">Tenés ${r.horas || 24} horas para transferir y subir el comprobante; si no, las localidades pueden liberarse. ${email ? `Te mandamos estos datos a <b>${esc(email)}</b> (revisá spam).` : ''}</p>` : ''}\n    ${puedeSubir ? `\n    <h3 style=\"font-family:'Playfair Display',serif;color:var(--gold);margin:22px 0 10px\">${r.tiene_comprobante ? 'Reemplazar comprobante' : 'Subí tu comprobante'}</h3>\n    <label class=\"drop\"><input type=\"file\" id=\"archivo\" accept=\"image/*,application/pdf\"><b>Tocá para elegir</b> la captura o el PDF de la transferencia</label>\n    <div id=\"prev\"></div>\n    <button class=\"btn btn-gold oculto\" id=\"subir\" style=\"width:100%;margin-top:14px\">Enviar comprobante</button>\n    <div id=\"subirMsg\"></div>` : ''}\n    <button class=\"btn btn-ghost\" id=\"otra\" style=\"width:100%;margin-top:16px\">Hacer otra reserva</button>`;\n  document.querySelectorAll('[data-copiar]').forEach((b) => b.onclick = () => { navigator.clipboard?.writeText(b.dataset.copiar); b.textContent = '¡Copiado!'; setTimeout(() => b.textContent = 'Copiar', 1500); });\n  $('#otra').onclick = () => { $('#resultado').classList.add('oculto'); tab('nueva'); cargar(); };\n  if (puedeSubir) prepararSubida(r.codigo, email || $('#cEmail').value);\n  $('#resultado').scrollIntoView({ behavior: 'smooth', block: 'start' });\n}\n\nfunction prepararSubida(codigo, email) {\n  let dataURL = null;\n  $('#archivo').onchange = async (e) => {\n    const file = e.target.files[0]; if (!file) return;\n    msg('#subirMsg', ''); $('#subir').classList.add('oculto');\n    try {\n      dataURL = await comprimir(file);\n      $('#prev').innerHTML = dataURL.startsWith('data:application/pdf') ? `<p class=\"nota\" style=\"text-align:center\">📄 ${esc(file.name)}</p>` : `<img class=\"preview\" src=\"${dataURL}\">`;\n      $('#subir').classList.remove('oculto');\n    } catch (err) { msg('#subirMsg', esc(err.message)); }\n  };\n  $('#subir').onclick = async () => {\n    $('#subir').disabled = true; $('#subir').textContent = 'Enviando…';\n    try {\n      await api(`/api/reservas/${codigo}/comprobante`, { method: 'POST', body: JSON.stringify({ email, archivo: dataURL }) });\n      const r = await api(`/api/reservas/${codigo}?email=${encodeURIComponent(email)}`);\n      mostrarReserva(r, null);\n      msg('#subirMsg', '');\n    } catch (err) { msg('#subirMsg', esc(err.message)); $('#subir').disabled = false; $('#subir').textContent = 'Enviar comprobante'; }\n  };\n}\n\n// Achica las fotos para que suban rápido (y entren en la base).\nasync function comprimir(file) {\n  const leer = (f) => new Promise((ok, mal) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = mal; fr.readAsDataURL(f); });\n  if (file.type === 'application/pdf') {\n    if (file.size > 1_300_000) throw new Error('El PDF pesa mucho. Mandá una captura de pantalla.');\n    return leer(file);\n  }\n  if (!file.type.startsWith('image/') && !/\\.(heic|heif)$/i.test(file.name)) throw new Error('Elegí una imagen o un PDF.');\n  const src = await leer(file);\n  const img = await new Promise((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => mal(new Error('No pudimos leer la imagen. Probá con una captura de pantalla.')); i.src = src; });\n  for (const [lado, q] of [[1600, .78], [1200, .65], [900, .55]]) {\n    const k = Math.min(1, lado / Math.max(img.width, img.height));\n    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);\n    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);\n    const out = c.toDataURL('image/jpeg', q);\n    if (out.length < 1_700_000) return out;\n  }\n  throw new Error('La imagen es muy pesada. Probá con una captura de pantalla.');\n}\n\nfunction tab(cual) {\n  const nueva = cual === 'nueva';\n  $('#form').classList.toggle('oculto', !nueva); $('#consulta').classList.toggle('oculto', nueva); $('#resultado').classList.add('oculto');\n  $('#tabNueva').className = 'btn ' + (nueva ? 'btn-gold' : 'btn-ghost');\n  $('#tabConsultar').className = 'btn ' + (nueva ? 'btn-ghost' : 'btn-gold');\n}\n$('#tabNueva').onclick = () => tab('nueva');\n$('#tabConsultar').onclick = () => {\n  tab('consultar');\n  try { const g = JSON.parse(localStorage.getItem('pt_reserva') || 'null'); if (g && !$('#cCodigo').value) { $('#cCodigo').value = g.codigo; $('#cEmail').value = g.email; } } catch {}\n};\n$('#consulta').onsubmit = async (e) => {\n  e.preventDefault(); msg('#consultaMsg', '');\n  const codigo = $('#cCodigo').value.trim().toUpperCase(), email = $('#cEmail').value.trim();\n  if (codigo.length !== 6 || !email) return msg('#consultaMsg', 'Completá el código (6 caracteres) y tu email.');\n  try { const r = await api(`/api/reservas/${codigo}?email=${encodeURIComponent(email)}`); guardar(codigo, email); mostrarReserva(r, null); }\n  catch (err) { msg('#consultaMsg', esc(err.message)); }\n};\n\n// Link directo: /?reserva=ABC123&email=...\nconst qs = new URLSearchParams(location.search);\nif (qs.get('reserva')) { tab('consultar'); $('#cCodigo').value = qs.get('reserva'); $('#cEmail').value = qs.get('email') || ''; }\n\ncargar();\nsetInterval(() => { if (!$('#form').classList.contains('oculto')) cargar(); }, 60000);\n</script>\n</body>\n</html>\n";
const PAGINA_ADMIN = "<!doctype html>\n<html lang=\"es\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex\">\n<title>Panel de reservas · Plot Twist</title>\n<style>\n:root{--bg:#0f0d0a;--panel:#1a1611;--panel2:#231e17;--line:#3a3127;--gold:#e2c27a;--gold2:#b8954a;--txt:#efe9df;--mut:#a89f90;--ok:#7ccf8e;--warn:#f0b65a;--err:#ff8a7a;--blue:#8cc6ff}\n*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}\n.wrap{max-width:1000px;margin:0 auto;padding:16px}\nh1{font-family:Georgia,serif;color:var(--gold);font-size:24px;margin:6px 0 16px;display:flex;justify-content:space-between;align-items:center;gap:10px}\nh2{font-family:Georgia,serif;color:var(--gold);font-size:19px;margin:0}\n.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px}\n.btn{border:0;border-radius:10px;padding:10px 14px;font:600 14px system-ui;cursor:pointer;background:var(--panel2);color:var(--txt);border:1px solid var(--line);text-decoration:none;display:inline-flex;align-items:center;gap:6px;justify-content:center}\n.btn:active{transform:scale(.98)}.btn[disabled]{opacity:.5}\n.gold{background:linear-gradient(180deg,#f0d48f,var(--gold2));color:#1b1408;border:0}\n.ok{background:#1f4a2b;border-color:#2f6b3e;color:#d4f7dc}\n.rojo{background:#4a1f1a;border-color:#6b2a20;color:#ffd0c7}\n.wa{background:#0f4a33;border-color:#1b6b4b;color:#c9f5df}\ninput,select,textarea{background:#0d0b09;border:1px solid var(--line);border-radius:10px;padding:10px 12px;color:var(--txt);font:15px system-ui;width:100%}\nlabel{font-size:13px;color:var(--mut);display:block;margin-bottom:4px}\n.funcs{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px}\n.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:12px 0}\n.stat{background:var(--panel2);border-radius:10px;padding:8px;text-align:center}\n.stat b{display:block;font-size:22px}.stat span{font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}\n.disp b{color:var(--gold)}.neg b{color:var(--err)}\n.fila{display:flex;gap:8px;align-items:center;flex-wrap:wrap}\n.filtros{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px;margin:4px 0 12px}\n.filtros button{white-space:nowrap}\n.filtros .act{background:var(--gold);color:#1b1408;border-color:var(--gold)}\n.res{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--line);border-radius:12px;padding:14px;margin-bottom:10px}\n.res.comprobante{border-left-color:var(--blue)}.res.pagada{border-left-color:var(--ok)}.res.pendiente{border-left-color:var(--warn)}.res.vencida,.res.cancelada{border-left-color:var(--err);opacity:.8}\n.res .top{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}\n.res .nom{font-weight:700;font-size:17px}\n.cod{font-family:ui-monospace,Menlo,monospace;color:var(--gold);letter-spacing:.1em}\n.meta{color:var(--mut);font-size:13px;margin-top:2px}\n.acc{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}\n.estado{border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700;white-space:nowrap}\n.e-pendiente{background:#3b2e12;color:var(--warn)}.e-comprobante{background:#13283b;color:var(--blue)}.e-pagada{background:#14301c;color:var(--ok)}.e-cancelada,.e-vencida{background:#3a1713;color:var(--err)}\n.toggle{display:flex;align-items:center;gap:8px;font-size:14px}\n.toggle input{width:20px;height:20px}\n.modal{position:fixed;inset:0;background:#000c;display:flex;align-items:center;justify-content:center;padding:14px;z-index:9}\n.modal .card{max-width:640px;width:100%;max-height:92vh;overflow:auto}\n.modal img{max-width:100%;border-radius:10px;display:block;margin:10px auto}\n.modal iframe{width:100%;height:70vh;border:0;border-radius:10px;background:#fff}\n.oculto{display:none!important}\n.msg{border-radius:10px;padding:10px 12px;margin-top:10px;font-size:14px;background:#3a1713;color:#ffc3b8}\n.toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#1f4a2b;color:#d4f7dc;padding:10px 16px;border-radius:10px;z-index:10;font-weight:600}\n.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.aviso{background:#3b2e12;color:#f7dca8;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:12px}\n@media (max-width:700px){.funcs{grid-template-columns:1fr}}\n@media print{body{background:#fff;color:#000}.noprint{display:none!important}}\n</style>\n</head>\n<body>\n<div class=\"wrap\">\n\n  <!-- Login -->\n  <div id=\"login\" class=\"card\" style=\"max-width:380px;margin:12vh auto\">\n    <h1 style=\"justify-content:center\">🎭 Panel de reservas</h1>\n    <form id=\"loginForm\">\n      <label for=\"clave\">Contraseña</label>\n      <input id=\"clave\" type=\"password\" autocomplete=\"current-password\">\n      <button class=\"btn gold\" style=\"width:100%;margin-top:12px\">Entrar</button>\n      <div id=\"loginMsg\"></div>\n    </form>\n  </div>\n\n  <!-- Panel -->\n  <div id=\"panel\" class=\"oculto\">\n    <h1><span>🎭 Reservas</span>\n      <span class=\"fila noprint\" style=\"flex-wrap:nowrap\"><button class=\"btn\" id=\"refrescar\">↻</button><button class=\"btn\" id=\"salir\">Salir</button></span></h1>\n    <div id=\"avisoMail\" class=\"aviso oculto noprint\">⚠️ Los mails automáticos están desactivados (falta cargar BREVO_API_KEY). Podés avisar por WhatsApp con el botón verde.</div>\n    <div class=\"funcs noprint\" id=\"funcs\"></div>\n\n    <div class=\"fila noprint\" style=\"justify-content:space-between;margin-bottom:8px\">\n      <select id=\"fFuncion\" style=\"width:auto\"></select>\n      <input id=\"buscar\" placeholder=\"Buscar nombre, código, mail…\" style=\"flex:1;min-width:160px\">\n    </div>\n    <div class=\"filtros noprint\" id=\"filtros\"></div>\n    <div id=\"lista\"></div>\n\n    <div class=\"card noprint\" style=\"margin-top:24px\">\n      <h2>Afiche de la página</h2>\n      <div class=\"fila\" style=\"margin-top:10px;align-items:flex-start\">\n        <img id=\"aficheActual\" src=\"/afiche.jpg\" style=\"width:90px;border-radius:8px\" onerror=\"this.style.display='none'\">\n        <div style=\"flex:1\">\n          <label class=\"btn\" style=\"display:inline-flex\">📷 Elegir imagen<input type=\"file\" id=\"aficheFile\" accept=\"image/*\" style=\"display:none\"></label>\n          <p style=\"color:var(--mut);font-size:13px;margin:8px 0 0\">Se achica sola. Aparece en la portada de la página.</p>\n        </div>\n      </div>\n    </div>\n  </div>\n</div>\n\n<!-- Modal -->\n<div class=\"modal oculto\" id=\"modal\"><div class=\"card\" id=\"modalBody\"></div></div>\n\n<script>\nconst $ = (s) => document.querySelector(s);\nconst pesos = (n) => '$' + Number(n).toLocaleString('es-AR');\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nlet clave = ''; try { clave = localStorage.getItem('pt_admin') || ''; } catch {}\nlet datos = { funciones: [], reservas: [] }, filtro = 'comprobante', fFuncion = '';\n\nconst ESTADOS = { comprobante: 'A revisar', pendiente: 'Esperando pago', pagada: 'Pagada', vencida: 'Vencida', cancelada: 'Cancelada' };\nconst ALIAS = 'TEATRO.TV.CINE', BANCO = 'BBVA', TITULAR = 'Eliana B Migliarini';\n\nasync function api(url, opts = {}) {\n  const r = await fetch(url, { ...opts, headers: { 'content-type': 'application/json', 'x-admin-key': clave, ...(opts.headers || {}) } });\n  if (r.status === 401) { salir(); throw new Error('Contraseña incorrecta'); }\n  const d = await r.json().catch(() => ({}));\n  if (!r.ok) throw new Error(d.error || 'Error de conexión');\n  return d;\n}\nfunction toast(t) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; document.body.append(d); setTimeout(() => d.remove(), 2200); }\nfunction salir() { clave = ''; try { localStorage.removeItem('pt_admin'); } catch {} $('#panel').classList.add('oculto'); $('#login').classList.remove('oculto'); }\n\n$('#loginForm').onsubmit = async (e) => {\n  e.preventDefault(); clave = $('#clave').value;\n  try { await api('/api/admin/login', { method: 'POST' }); try { localStorage.setItem('pt_admin', clave); } catch {} entrar(); }\n  catch (err) { $('#loginMsg').innerHTML = `<div class=\"msg\">${esc(err.message)}</div>`; }\n};\n$('#salir').onclick = salir;\n$('#refrescar').onclick = () => cargar().then(() => toast('Actualizado'));\n\nfunction entrar() { $('#login').classList.add('oculto'); $('#panel').classList.remove('oculto'); cargar(); }\n\nasync function cargar() {\n  datos = await api('/api/admin/resumen');\n  $('#avisoMail').classList.toggle('oculto', datos.mails);\n  pintarFunciones(); pintarFiltros(); pintarLista();\n}\n\nfunction pintarFunciones() {\n  $('#funcs').innerHTML = datos.funciones.map((f) => `\n    <div class=\"card\">\n      <h2>${esc(f.etiqueta)}</h2>\n      <div class=\"stats\">\n        <div class=\"stat ${f.disponibles < 0 ? 'neg' : 'disp'}\"><b>${f.disponibles}</b><span>Libres</span></div>\n        <div class=\"stat\"><b style=\"color:var(--ok)\">${f.pagadas}</b><span>Pagadas</span></div>\n        <div class=\"stat\"><b style=\"color:var(--blue)\">${f.a_revisar}</b><span>A revisar</span></div>\n        <div class=\"stat\"><b style=\"color:var(--warn)\">${f.pendientes}</b><span>Sin pagar</span></div>\n      </div>\n      <div class=\"fila\" style=\"justify-content:space-between\">\n        <label class=\"toggle\"><input type=\"checkbox\" data-abrir=\"${f.id}\" ${f.abierta ? 'checked' : ''}> Venta online abierta</label>\n        <span class=\"fila\"><label style=\"margin:0\">Cupo web</label><input type=\"number\" min=\"0\" value=\"${f.cupo}\" data-cupo=\"${f.id}\" style=\"width:80px\"></span>\n      </div>\n      <button class=\"btn gold\" style=\"width:100%;margin-top:10px\" data-manual=\"${f.id}\">＋ Marcar localidades vendidas / reservadas</button>\n    </div>`).join('');\n  document.querySelectorAll('[data-abrir]').forEach((el) => el.onchange = async () => {\n    await api('/api/admin/funciones/' + el.dataset.abrir, { method: 'POST', body: JSON.stringify({ abierta: el.checked }) });\n    toast(el.checked ? 'Venta online abierta' : 'Venta online cerrada'); cargar();\n  });\n  document.querySelectorAll('[data-cupo]').forEach((el) => el.onchange = async () => {\n    try { await api('/api/admin/funciones/' + el.dataset.cupo, { method: 'POST', body: JSON.stringify({ cupo: el.value }) }); toast('Cupo actualizado'); cargar(); }\n    catch (err) { alert(err.message); }\n  });\n  document.querySelectorAll('[data-manual]').forEach((el) => el.onclick = () => modalManual(el.dataset.manual));\n}\n\nfunction pintarFiltros() {\n  const sel = $('#fFuncion');\n  sel.innerHTML = `<option value=\"\">Todas las funciones</option>` + datos.funciones.map((f) => `<option value=\"${f.id}\" ${f.id === fFuncion ? 'selected' : ''}>${esc(f.etiqueta)}</option>`).join('');\n  sel.onchange = () => { fFuncion = sel.value; pintarFiltros(); pintarLista(); };\n  const base = datos.reservas.filter((r) => !fFuncion || r.funcion_id === fFuncion);\n  const n = (e) => base.filter((r) => e === 'todas' || r.estado === e).length;\n  $('#filtros').innerHTML = ['comprobante', 'pendiente', 'pagada', 'vencida', 'cancelada', 'todas']\n    .map((e) => `<button class=\"btn ${filtro === e ? 'act' : ''}\" data-f=\"${e}\">${e === 'todas' ? 'Todas' : ESTADOS[e]} (${n(e)})</button>`).join('')\n    + `<button class=\"btn\" id=\"imprimir\">🖨 Lista para la puerta</button>`;\n  document.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { filtro = b.dataset.f; pintarFiltros(); pintarLista(); });\n  $('#imprimir').onclick = listaPuerta;\n}\n$('#buscar').oninput = () => pintarLista();\n\nfunction pintarLista() {\n  const q = $('#buscar').value.trim().toLowerCase();\n  const fn = Object.fromEntries(datos.funciones.map((f) => [f.id, f.etiqueta]));\n  const lista = datos.reservas.filter((r) => (filtro === 'todas' || r.estado === filtro) && (!fFuncion || r.funcion_id === fFuncion)\n    && (!q || [r.nombre, r.codigo, r.email, r.telefono].join(' ').toLowerCase().includes(q)));\n  if (!lista.length) { $('#lista').innerHTML = `<p style=\"color:var(--mut);text-align:center;padding:30px\">No hay reservas en esta vista.</p>`; return; }\n  $('#lista').innerHTML = lista.map((r) => `\n    <div class=\"res ${r.estado}\">\n      <div class=\"top\">\n        <div><div class=\"nom\">${esc(r.nombre)}</div>\n          <div class=\"meta\"><span class=\"cod\">${r.codigo}</span> · ${esc(fn[r.funcion_id] || r.funcion_id)}</div></div>\n        <span class=\"estado e-${r.estado}\">${ESTADOS[r.estado]}</span>\n      </div>\n      <div style=\"margin-top:6px\"><b>${r.cantidad}</b> entrada${r.cantidad > 1 ? 's' : ''} · <b>${pesos(r.monto)}</b> ${r.origen === 'manual' ? '<span class=\"meta\">(cargada a mano)</span>' : ''}</div>\n      <div class=\"meta\">${r.email ? `✉️ ${esc(r.email)}` : ''} ${r.telefono ? ` · 📱 ${esc(r.telefono)}` : ''}</div>\n      <div class=\"meta\">Creada ${fecha(r.creada)}${r.notas ? ` · 📝 ${esc(r.notas)}` : ''}</div>\n      <div class=\"acc\">\n        ${r.tiene_comprobante ? `<button class=\"btn\" data-ver=\"${r.id}\">🧾 Ver comprobante</button>` : ''}\n        ${r.estado !== 'pagada' ? `<button class=\"btn ok\" data-pagar=\"${r.id}\">✓ Confirmar pago</button>` : ''}\n        ${r.telefono ? `<a class=\"btn wa\" target=\"_blank\" rel=\"noopener\" href=\"${linkWA(r, fn[r.funcion_id])}\">WhatsApp</a>` : ''}\n        ${r.estado !== 'cancelada' ? `<button class=\"btn rojo\" data-cancelar=\"${r.id}\">✕ Cancelar</button>` : ''}\n        ${['cancelada', 'vencida', 'pagada'].includes(r.estado) ? `<button class=\"btn\" data-pend=\"${r.id}\">↺ Volver a pendiente</button>` : ''}\n        <button class=\"btn\" data-nota=\"${r.id}\">📝</button>\n      </div>\n    </div>`).join('');\n  const porId = (id) => datos.reservas.find((r) => r.id == id);\n  document.querySelectorAll('[data-ver]').forEach((b) => b.onclick = () => verComprobante(porId(b.dataset.ver)));\n  document.querySelectorAll('[data-pagar]').forEach((b) => b.onclick = () => confirmarPago(porId(b.dataset.pagar)));\n  document.querySelectorAll('[data-cancelar]').forEach((b) => b.onclick = () => cancelar(porId(b.dataset.cancelar)));\n  document.querySelectorAll('[data-pend]').forEach((b) => b.onclick = () => cambiar(b.dataset.pend, { estado: 'pendiente' }, 'Volvió a pendiente (24 h nuevas)'));\n  document.querySelectorAll('[data-nota]').forEach((b) => b.onclick = () => { const r = porId(b.dataset.nota); const t = prompt('Nota interna para ' + r.nombre, r.notas || ''); if (t !== null) cambiar(r.id, { notas: t }, 'Nota guardada'); });\n}\n\nasync function cambiar(id, body, ok) {\n  try { await api('/api/admin/reservas/' + id, { method: 'POST', body: JSON.stringify(body) }); toast(ok); cerrarModal(); await cargar(); }\n  catch (err) { alert(err.message); }\n}\nfunction confirmarPago(r) {\n  const f = datos.funciones.find((x) => x.id === r.funcion_id);\n  const ocupa = ['pagada', 'comprobante', 'pendiente'].includes(r.estado);\n  const sobre = !ocupa && f && f.disponibles < r.cantidad;\n  abrirModal(`<h2>Confirmar pago</h2>\n    <p><b>${esc(r.nombre)}</b> · ${r.codigo}<br>${r.cantidad} entrada${r.cantidad > 1 ? 's' : ''} · <b>${pesos(r.monto)}</b></p>\n    ${sobre ? `<div class=\"aviso\">⚠️ Esta reserva estaba ${r.estado} y ya no hay lugar suficiente (libres: ${f.disponibles}). Si la confirmás vas a quedar sobrevendida; podés subir el cupo después.</div>` : ''}\n    ${r.email && datos.mails ? `<label class=\"toggle\"><input type=\"checkbox\" id=\"avisar\" checked> Mandarle el mail de confirmación a ${esc(r.email)}</label>` : ''}\n    <div class=\"fila\" style=\"margin-top:14px\"><button class=\"btn ok\" id=\"si\" style=\"flex:1\">✓ Confirmar</button><button class=\"btn\" onclick=\"cerrarModal()\">Volver</button></div>`);\n  $('#si').onclick = () => cambiar(r.id, { estado: 'pagada', avisar: $('#avisar') ? $('#avisar').checked : false }, 'Pago confirmado ✓');\n}\nfunction cancelar(r) {\n  abrirModal(`<h2>Cancelar reserva</h2><p><b>${esc(r.nombre)}</b> · ${r.codigo} · ${r.cantidad} entrada(s).<br>Las localidades vuelven a quedar libres en la web.</p>\n    ${r.email && datos.mails ? `<label class=\"toggle\"><input type=\"checkbox\" id=\"avisar\"> Avisarle por mail</label>` : ''}\n    <div class=\"fila\" style=\"margin-top:14px\"><button class=\"btn rojo\" id=\"si\" style=\"flex:1\">✕ Cancelar reserva</button><button class=\"btn\" onclick=\"cerrarModal()\">Volver</button></div>`);\n  $('#si').onclick = () => cambiar(r.id, { estado: 'cancelada', avisar: $('#avisar') ? $('#avisar').checked : false }, 'Reserva cancelada');\n}\nasync function verComprobante(r) {\n  abrirModal('<p>Cargando comprobante…</p>');\n  try {\n    const res = await fetch(`/api/admin/reservas/${r.id}/comprobante`, { headers: { 'x-admin-key': clave } });\n    if (!res.ok) throw new Error('No se pudo cargar');\n    const blob = await res.blob(), url = URL.createObjectURL(blob);\n    abrirModal(`<div class=\"fila\" style=\"justify-content:space-between\"><h2>${esc(r.nombre)} · ${pesos(r.monto)}</h2><button class=\"btn\" onclick=\"cerrarModal()\">✕</button></div>\n      ${blob.type === 'application/pdf' ? `<iframe src=\"${url}\"></iframe>` : `<img src=\"${url}\">`}\n      <div class=\"fila\"><a class=\"btn\" href=\"${url}\" download=\"comprobante-${r.codigo}\">⬇ Descargar</a>\n      ${r.estado !== 'pagada' ? `<button class=\"btn ok\" id=\"pagarDesde\" style=\"flex:1\">✓ Confirmar pago</button>` : ''}</div>`);\n    if ($('#pagarDesde')) $('#pagarDesde').onclick = () => confirmarPago(r);\n  } catch (err) { abrirModal(`<p>${esc(err.message)}</p><button class=\"btn\" onclick=\"cerrarModal()\">Cerrar</button>`); }\n}\nfunction modalManual(funcionId) {\n  const f = datos.funciones.find((x) => x.id === funcionId);\n  abrirModal(`<h2>Marcar localidades · ${esc(f.etiqueta)}</h2>\n    <p style=\"color:var(--mut);font-size:14px;margin-top:4px\">Para ventas en efectivo, invitaciones o reservas que te llegaron por otro lado. Se descuentan del cupo de la web al instante. Libres ahora: <b>${f.disponibles}</b>.</p>\n    <div class=\"grid2\">\n      <div><label>Cantidad *</label><input id=\"mCant\" type=\"number\" min=\"1\" value=\"1\"></div>\n      <div><label>Estado</label><select id=\"mEstado\"><option value=\"pagada\">Pagada</option><option value=\"pendiente\">Pendiente de pago</option></select></div>\n    </div>\n    <div style=\"margin-top:10px\"><label>Nombre</label><input id=\"mNombre\" placeholder=\"Ej: Juan Pérez / Invitaciones elenco\"></div>\n    <div class=\"grid2\" style=\"margin-top:10px\">\n      <div><label>WhatsApp</label><input id=\"mTel\" type=\"tel\"></div>\n      <div><label>Email</label><input id=\"mEmail\" type=\"email\"></div>\n    </div>\n    <div class=\"grid2\" style=\"margin-top:10px\">\n      <div><label>Monto total</label><input id=\"mMonto\" type=\"number\" min=\"0\" placeholder=\"${pesos(datos.precio)} c/u si lo dejás vacío\"></div>\n      <div><label>Nota</label><input id=\"mNotas\" placeholder=\"Efectivo, invitación…\"></div>\n    </div>\n    ${datos.mails ? `<label class=\"toggle\" style=\"margin-top:10px\"><input type=\"checkbox\" id=\"mAvisar\"> Mandar mail de confirmación (si cargaste email)</label>` : ''}\n    <div id=\"mMsg\"></div>\n    <div class=\"fila\" style=\"margin-top:14px\"><button class=\"btn gold\" id=\"mOk\" style=\"flex:1\">Guardar</button><button class=\"btn\" onclick=\"cerrarModal()\">Volver</button></div>`);\n  $('#mOk').onclick = async () => {\n    try {\n      const r = await api('/api/admin/reservas', { method: 'POST', body: JSON.stringify({\n        funcion_id: funcionId, cantidad: $('#mCant').value, estado: $('#mEstado').value, nombre: $('#mNombre').value,\n        telefono: $('#mTel').value, email: $('#mEmail').value, monto: $('#mMonto').value, notas: $('#mNotas').value, avisar: $('#mAvisar')?.checked }) });\n      toast('Guardado · código ' + r.codigo); cerrarModal(); cargar();\n    } catch (err) { $('#mMsg').innerHTML = `<div class=\"msg\">${esc(err.message)}</div>`; }\n  };\n}\nfunction listaPuerta() {\n  const funcs = fFuncion ? datos.funciones.filter((f) => f.id === fFuncion) : datos.funciones;\n  const w = window.open('', '_blank');\n  w.document.write(`<html><head><meta charset=\"utf-8\"><title>Lista para la puerta</title><style>body{font:14px system-ui;padding:20px}table{width:100%;border-collapse:collapse;margin-bottom:30px}td,th{border:1px solid #999;padding:6px;text-align:left}th{background:#eee}</style></head><body>`\n    + funcs.map((f) => {\n      const rs = datos.reservas.filter((r) => r.funcion_id === f.id && r.estado === 'pagada').sort((a, b) => a.nombre.localeCompare(b.nombre));\n      return `<h2>${esc(f.etiqueta)} — ${rs.reduce((s, r) => s + r.cantidad, 0)} entradas pagadas</h2><table><tr><th>✓</th><th>Nombre</th><th>Código</th><th>Entradas</th><th>Teléfono</th></tr>`\n        + rs.map((r) => `<tr><td style=\"width:30px\"></td><td>${esc(r.nombre)}</td><td>${r.codigo}</td><td>${r.cantidad}</td><td>${esc(r.telefono || '')}</td></tr>`).join('') + '</table>';\n    }).join('') + `<script>print()<\\/script></body></html>`);\n  w.document.close();\n}\n\nfunction linkWA(r, funcion) {\n  let n = (r.telefono || '').replace(/\\D/g, '');\n  if (n.startsWith('00')) n = n.slice(2);\n  if (n.startsWith('0')) n = n.slice(1);\n  if (!n.startsWith('54')) { n = n.replace(/^(\\d{2,4})15(\\d{6,8})$/, '$1$2'); n = '549' + n; }\n  else if (!n.startsWith('549')) n = '549' + n.slice(2);\n  const nombre = r.nombre.split(' ')[0];\n  const txt = r.estado === 'pagada'\n    ? `¡Hola ${nombre}! 🎭 Confirmamos tu pago. Tu reserva ${r.codigo} para *Plot Twist y el zapato perdido* (${funcion}) está confirmada: ${r.cantidad} entrada(s). Presentá tu nombre o código en la boletería de la Sala Cortázar, Paseo La Plaza. La ubicación es libre, te recomendamos llegar con tiempo. ¡Te esperamos!`\n    : r.estado === 'cancelada'\n    ? `Hola ${nombre}, te escribimos por tu reserva ${r.codigo} de Plot Twist (${funcion}), que figura cancelada. Si ya transferiste o querés reactivarla, respondé este mensaje.`\n    : `¡Hola ${nombre}! 🎭 Recibimos tu reserva ${r.codigo} para *Plot Twist y el zapato perdido* (${funcion}): ${r.cantidad} entrada(s), total ${pesos(r.monto)}. Para confirmarla transferí al alias *${ALIAS}* (${BANCO}, a nombre de ${TITULAR}) y subí el comprobante en la página o mandalo por acá. ¡Gracias!`;\n  return `https://wa.me/${n}?text=${encodeURIComponent(txt)}`;\n}\nfunction fecha(s) { const d = new Date(s.replace(' ', 'T') + 'Z'); return d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }\nfunction abrirModal(html) { $('#modalBody').innerHTML = html; $('#modal').classList.remove('oculto'); }\nfunction cerrarModal() { $('#modal').classList.add('oculto'); }\n$('#modal').onclick = (e) => { if (e.target.id === 'modal') cerrarModal(); };\n\n$('#aficheFile').onchange = async (e) => {\n  const file = e.target.files[0]; if (!file) return;\n  try {\n    const src = await new Promise((ok, mal) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = mal; fr.readAsDataURL(file); });\n    const img = await new Promise((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => mal(new Error('No se pudo leer la imagen')); i.src = src; });\n    let out = '';\n    for (const [lado, q] of [[1400, .85], [1100, .75], [800, .7]]) {\n      const k = Math.min(1, lado / Math.max(img.width, img.height));\n      const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);\n      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);\n      out = c.toDataURL('image/jpeg', q); if (out.length < 1_500_000) break;\n    }\n    await api('/api/admin/afiche', { method: 'POST', body: JSON.stringify({ archivo: out }) });\n    $('#aficheActual').style.display = ''; $('#aficheActual').src = '/afiche.jpg?' + Date.now();\n    toast('Afiche actualizado');\n  } catch (err) { alert(err.message); }\n};\n\nif (clave) api('/api/admin/login', { method: 'POST' }).then(entrar).catch(() => {});\nsetInterval(() => { if (clave && $('#modal').classList.contains('oculto')) cargar().catch(() => {}); }, 60000);\n</script>\n</body>\n</html>\n";
