// Crear usuarios y poner contraseñas nuevas desde el panel del administrador.
// Solo la puede usar un administrador activo: se comprueba con SU propia sesión
// (la función es_admin() de la base de datos) antes de hacer nada.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const url = Deno.env.get('SUPABASE_URL')!;
  const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  // 1) ¿Quién llama? Tiene que ser un administrador activo.
  const caller = createClient(url, anon, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    auth: { persistSession: false },
  });
  const { data: esAdmin, error: adminError } = await caller.rpc('es_admin');
  if (adminError || esAdmin !== true) return json({ error: 'Solo el administrador puede hacer esto.' }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: 'Datos no válidos.' }, 400); }

  const admin = createClient(url, service, { auth: { persistSession: false } });
  const usuario = String(body.usuario ?? '').trim().toLowerCase();
  const clave = String(body.clave ?? '');
  if (!/^[a-z0-9][a-z0-9._-]{1,29}$/.test(usuario)) {
    return json({ error: 'El usuario debe tener de 2 a 30 caracteres: letras, números, punto, guion o guion bajo, sin espacios.' }, 400);
  }
  if (clave.length < 6 || clave.length > 72) {
    return json({ error: 'La contraseña debe tener entre 6 y 72 caracteres.' }, 400);
  }

  if (body.accion === 'crear') {
    const dominio = String(body.dominio ?? 'mibot.app').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9.-]{2,60}$/.test(dominio)) return json({ error: 'Dominio no válido.' }, 400);
    const { data, error } = await admin.auth.admin.createUser({
      email: `${usuario}@${dominio}`,
      password: clave,
      email_confirm: true,
    });
    if (error || !data.user) {
      const ya = /already|registered|exists/i.test(error?.message ?? '');
      return json({ error: ya ? 'Ya existe un usuario con ese nombre.' : (error?.message ?? 'No se pudo crear el usuario.') }, ya ? 409 : 400);
    }
    // El perfil lo crea la base de datos solo (asesor, sin cuenta). Aquí se le pone el nombre, si se dio.
    const nombre = String(body.nombre ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (nombre) await admin.from('perfiles').update({ nombre }).eq('id', data.user.id);
    return json({ ok: true, usuario, id: data.user.id });
  }

  if (body.accion === 'clave') {
    const { data: perfil } = await admin.from('perfiles').select('id').eq('usuario', usuario).maybeSingle();
    if (!perfil) return json({ error: 'No existe ese usuario.' }, 404);
    const { error } = await admin.auth.admin.updateUserById(perfil.id, { password: clave });
    if (error) return json({ error: error.message }, 400);
    return json({ ok: true, usuario });
  }

  return json({ error: 'Acción no válida.' }, 400);
});
