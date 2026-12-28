-- =====================================================================
-- Mi bot · QR — base de datos para varios usuarios (Supabase)
-- Pégalo completo en Supabase → SQL Editor → Run. Es seguro volver a correrlo.
--
-- Reglas:
--   * admin: ve y edita todo (cuentas, usuarios, registro).
--   * asesor: SOLO puede pedir QR de la cuenta que se le asignó. Nunca lee el
--     código base: la base de datos arma el QR y lo deja registrado.
-- =====================================================================

-- ---------- Tablas ----------
create table if not exists public.cuentas (
  id      uuid primary key default gen_random_uuid(),
  alias   text not null unique check (char_length(alias) between 1 and 30),
  codigo  text not null,                       -- código de pago base (con su CRC)
  activa  boolean not null default true,
  creada  timestamptz not null default now()
);

create table if not exists public.perfiles (
  id        uuid primary key references auth.users (id) on delete cascade,
  usuario   text not null unique,
  rol       text not null default 'asesor' check (rol in ('admin', 'asesor')),
  cuenta_id uuid references public.cuentas (id) on delete set null,
  activo    boolean not null default true,
  creado    timestamptz not null default now(),
  nombre    text                                  -- nombre para mostrar (lo puede cambiar cada usuario)
);
alter table public.perfiles add column if not exists nombre text;

create table if not exists public.registros (
  id           bigint generated always as identity primary key,
  creado       timestamptz not null default now(),
  usuario_id   uuid references public.perfiles (id) on delete set null,
  usuario      text not null,
  cuenta_id    uuid references public.cuentas (id) on delete set null,
  cuenta_alias text not null,
  monto        numeric(14, 2) not null,
  payload      text not null,
  nombre       text                              -- nombre del usuario en el momento del cobro
);
alter table public.registros add column if not exists nombre text;
create index if not exists registros_creado_idx on public.registros (creado desc);
create index if not exists registros_usuario_idx on public.registros (usuario_id, creado desc);

-- ---------- Utilidades del código de pago ----------
-- CRC16-CCITT (el mismo de la app): polinomio 0x1021, inicio 0xFFFF.
create or replace function public.crc16(p_texto text)
returns text language plpgsql immutable as $$
declare
  b bytea := convert_to(p_texto, 'UTF8');
  c integer := 65535;
  i integer;
  k integer;
begin
  for i in 0 .. length(b) - 1 loop
    c := c # (get_byte(b, i) << 8);
    for k in 1 .. 8 loop
      if (c & 32768) <> 0 then
        c := ((c << 1) # 4129) & 65535;
      else
        c := (c << 1) & 65535;
      end if;
    end loop;
  end loop;
  return upper(lpad(to_hex(c), 4, '0'));
end $$;

-- Devuelve el valor de un campo de primer nivel (por ejemplo '59' = nombre).
create or replace function public.campo_emv(p_codigo text, p_id text)
returns text language plpgsql immutable as $$
declare
  pos integer := 1;
  largo integer := length(p_codigo);
  v_id text;
  v_len integer;
begin
  while pos + 3 <= largo loop
    v_id := substr(p_codigo, pos, 2);
    v_len := substr(p_codigo, pos + 2, 2)::integer;
    if v_id = p_id then
      return substr(p_codigo, pos + 4, v_len);
    end if;
    pos := pos + 4 + v_len;
  end loop;
  return null;
end $$;

-- Comprueba que un código base sea válido: estructura, CRC y campo de monto.
create or replace function public.validar_codigo(p_codigo text)
returns void language plpgsql immutable as $$
declare
  pos integer := 1;
  largo integer := length(p_codigo);
  v_id text;
  v_len integer;
  ultimo text;
  tiene_monto boolean := false;
begin
  if p_codigo is null or p_codigo <> btrim(p_codigo) or largo < 20 then
    raise exception 'El código de pago no es válido.';
  end if;
  begin
    while pos <= largo loop
      v_id := substr(p_codigo, pos, 2);
      if v_id !~ '^\d\d$' or substr(p_codigo, pos + 2, 2) !~ '^\d\d$' then
        raise exception 'estructura';
      end if;
      v_len := substr(p_codigo, pos + 2, 2)::integer;
      if pos + 4 + v_len - 1 > largo then
        raise exception 'estructura';
      end if;
      if v_id = '54' then tiene_monto := true; end if;
      ultimo := v_id;
      pos := pos + 4 + v_len;
    end loop;
  exception when others then
    raise exception 'El código de pago no es válido: revisa que esté completo y sin espacios de más.';
  end;
  if ultimo <> '63' or substr(p_codigo, largo - 7, 4) <> '6304' then
    raise exception 'El código de pago no termina con su campo de verificación.';
  end if;
  if public.crc16(substr(p_codigo, 1, largo - 4)) <> upper(substr(p_codigo, largo - 3)) then
    raise exception 'El código de pago está incompleto o alterado: su verificación (CRC) no coincide.';
  end if;
  if not tiene_monto then
    raise exception 'El código de pago no tiene un monto que se pueda cambiar.';
  end if;
end $$;

-- Cambia el monto (campo 54) conservando el formato del original y recalcula el CRC.
create or replace function public.reemplazar_monto(p_codigo text, p_monto bigint)
returns text language plpgsql immutable as $$
declare
  pos integer := 1;
  largo integer := length(p_codigo);
  v_id text;
  v_len integer;
  v_val text;
  salida text := '';
begin
  while pos <= largo loop
    v_id := substr(p_codigo, pos, 2);
    v_len := substr(p_codigo, pos + 2, 2)::integer;
    v_val := substr(p_codigo, pos + 4, v_len);
    if v_id = '54' then
      -- Si el original lleva decimales (970000.00), el nuevo también (150000.00).
      v_val := p_monto::text || case when v_val ~ '^\d+\.\d\d$' then '.00' else '' end;
    end if;
    if v_id <> '63' then
      salida := salida || v_id || lpad(length(v_val)::text, 2, '0') || v_val;
    end if;
    pos := pos + 4 + v_len;
  end loop;
  salida := salida || '6304';
  return salida || public.crc16(salida);
end $$;

create or replace function public.cuentas_validar()
returns trigger language plpgsql as $$
begin
  perform public.validar_codigo(new.codigo);
  return new;
end $$;

drop trigger if exists cuentas_validar_trg on public.cuentas;
create trigger cuentas_validar_trg
  before insert or update of codigo on public.cuentas
  for each row execute function public.cuentas_validar();

-- ---------- Usuarios ----------
-- Al crear un usuario en Authentication se crea su perfil (asesor, sin cuenta).
create or replace function public.crear_perfil()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.perfiles (id, usuario)
  values (new.id, lower(split_part(new.email, '@', 1)))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists al_crear_usuario on auth.users;
create trigger al_crear_usuario
  after insert on auth.users
  for each row execute function public.crear_perfil();

-- Perfiles de usuarios que ya existían antes de correr este archivo.
insert into public.perfiles (id, usuario)
select id, lower(split_part(email, '@', 1)) from auth.users
on conflict (id) do nothing;

create or replace function public.es_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.perfiles
    where id = auth.uid() and rol = 'admin' and activo
  )
$$;

-- ---------- Funciones que usa la app ----------
create or replace function public.mi_perfil()
returns json language sql stable security definer set search_path = public as $$
  select json_build_object('usuario', p.usuario, 'nombre', p.nombre, 'rol', p.rol, 'activo', p.activo, 'cuenta', c.alias)
  from public.perfiles p
  left join public.cuentas c on c.id = p.cuenta_id
  where p.id = auth.uid()
$$;

-- Cada usuario puede cambiar SU nombre para mostrar (nada más de su perfil).
create or replace function public.cambiar_mi_nombre(p_nombre text)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_nombre text := nullif(btrim(regexp_replace(coalesce(p_nombre, ''), '\s+', ' ', 'g')), '');
begin
  if auth.uid() is null then
    raise exception 'Inicia sesión para cambiar tu nombre.';
  end if;
  if v_nombre is not null and char_length(v_nombre) > 30 then
    raise exception 'El nombre puede tener hasta 30 caracteres.';
  end if;
  update public.perfiles set nombre = v_nombre where id = auth.uid() and activo;
  if not found then
    raise exception 'Tu usuario está desactivado o no está configurado.';
  end if;
  return json_build_object('nombre', v_nombre);
end $$;

-- Arma el QR de un monto, lo registra y lo devuelve. Es lo único que puede
-- hacer un asesor: nunca recibe el código base.
create or replace function public.generar_qr(p_monto numeric, p_cuenta uuid default null)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_perfil public.perfiles;
  v_cuenta public.cuentas;
  v_payload text;
  v_monto bigint;
  v_min constant bigint := 1000;
  v_max constant bigint := 3000000;
begin
  if v_uid is null then
    raise exception 'Inicia sesión para generar códigos.';
  end if;
  select * into v_perfil from public.perfiles where id = v_uid;
  if not found or not v_perfil.activo then
    raise exception 'Tu usuario está desactivado o no está configurado.';
  end if;
  if p_monto is null or p_monto <> trunc(p_monto) then
    raise exception 'El monto debe ser en pesos enteros, sin centavos.';
  end if;
  if p_monto < v_min or p_monto > v_max then
    raise exception 'Solo se generan montos entre $1.000 y $3.000.000.';
  end if;
  v_monto := p_monto::bigint;

  if v_perfil.rol = 'admin' then
    select * into v_cuenta from public.cuentas
    where activa and id = coalesce(p_cuenta, (select id from public.cuentas where activa order by creada, alias limit 1));
  else
    -- El asesor ignora cualquier cuenta que pida: solo usa la asignada.
    select * into v_cuenta from public.cuentas where activa and id = v_perfil.cuenta_id;
  end if;
  if not found then
    raise exception 'No tienes una cuenta asignada. Pídele al administrador que te asigne una.';
  end if;

  v_payload := public.reemplazar_monto(v_cuenta.codigo, v_monto);
  insert into public.registros (usuario_id, usuario, nombre, cuenta_id, cuenta_alias, monto, payload)
  values (v_uid, v_perfil.usuario, coalesce(v_perfil.nombre, v_perfil.usuario), v_cuenta.id, v_cuenta.alias, v_monto, v_payload);

  return json_build_object(
    'payload', v_payload,
    'comercio', btrim(coalesce(public.campo_emv(v_payload, '59'), '')),
    'cuenta', v_cuenta.alias,
    'monto', v_monto
  );
end $$;

-- ---------- Permisos ----------
alter table public.cuentas   enable row level security;
alter table public.perfiles  enable row level security;
alter table public.registros enable row level security;

drop policy if exists cuentas_admin   on public.cuentas;
drop policy if exists perfiles_ver    on public.perfiles;
drop policy if exists perfiles_admin  on public.perfiles;
drop policy if exists registros_ver   on public.registros;
drop policy if exists registros_borrar on public.registros;

create policy cuentas_admin on public.cuentas
  for all to authenticated using (public.es_admin()) with check (public.es_admin());
create policy perfiles_ver on public.perfiles
  for select to authenticated using (id = auth.uid() or public.es_admin());
create policy perfiles_admin on public.perfiles
  for update to authenticated using (public.es_admin()) with check (public.es_admin());
create policy registros_ver on public.registros
  for select to authenticated using (usuario_id = auth.uid() or public.es_admin());
-- Solo el administrador puede borrar registros (los QR que no terminaron en un pago).
create policy registros_borrar on public.registros
  for delete to authenticated using (public.es_admin());

revoke all on public.cuentas, public.perfiles, public.registros from anon, authenticated;
grant select, insert, update, delete on public.cuentas to authenticated;
grant select, update on public.perfiles to authenticated;
grant select, delete on public.registros to authenticated;

revoke execute on function public.generar_qr(numeric, uuid) from public, anon;
revoke execute on function public.mi_perfil() from public, anon;
revoke execute on function public.cambiar_mi_nombre(text) from public, anon;
revoke execute on function public.es_admin() from public, anon;
grant execute on function public.generar_qr(numeric, uuid) to authenticated;
grant execute on function public.mi_perfil() to authenticated;
grant execute on function public.cambiar_mi_nombre(text) to authenticated;
grant execute on function public.es_admin() to authenticated;
