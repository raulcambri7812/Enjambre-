-- Tablas para el modo Internet de Enjambre.
-- Ejecutar una vez en el SQL Editor de tu proyecto de Supabase.
-- Todo lo privado va cifrado desde el teléfono: el servidor solo guarda texto ilegible.

-- ============ Paquetes: chat público, SOS y mensajes privados cifrados ============
create table if not exists public.paquetes (
  id      bigint generated always as identity primary key,
  msg_id  text     not null unique check (char_length(msg_id) = 16),   -- mismo ID en Bluetooth e Internet
  tipo    smallint not null check (tipo in (0, 1, 3)),                 -- 0 chat, 1 SOS, 3 privado
  canal   text     not null default 'general' check (char_length(canal) between 1 and 32),  -- 'privado' para tipo 3
  para    text     check (para is null or char_length(para) = 16),     -- ID del destinatario (solo privados)
  payload text     not null check (char_length(payload) between 4 and 1800),                -- contenido en base64
  ts      bigint   not null,
  creado  timestamptz not null default now()
);
create index if not exists paquetes_canal_id_idx on public.paquetes (canal, id desc);
create index if not exists paquetes_para_id_idx  on public.paquetes (para, id desc) where para is not null;

-- ============ Identidades: nombre y llave pública firmados por cada teléfono ============
create table if not exists public.identidades (
  id          text   primary key check (char_length(id) = 16),
  payload     text   not null check (char_length(payload) between 4 and 700),
  ts          bigint not null,
  actualizado timestamptz not null default now()
);

alter table public.paquetes    enable row level security;
alter table public.identidades enable row level security;

drop policy if exists "leer paquetes" on public.paquetes;
create policy "leer paquetes" on public.paquetes for select to anon, authenticated using (true);
drop policy if exists "enviar paquetes" on public.paquetes;
create policy "enviar paquetes" on public.paquetes for insert to anon, authenticated with check (true);

drop policy if exists "leer identidades" on public.identidades;
create policy "leer identidades" on public.identidades for select to anon, authenticated using (true);
drop policy if exists "crear identidades" on public.identidades;
create policy "crear identidades" on public.identidades for insert to anon, authenticated with check (true);
drop policy if exists "actualizar identidades" on public.identidades;
create policy "actualizar identidades" on public.identidades for update to anon, authenticated using (true) with check (true);
-- Nadie puede borrar. Aunque alguien cambie una identidad, cada teléfono revisa la firma
-- del anuncio y descarta los que no coinciden.

-- Realtime: avisa a todos los teléfonos cuando entra algo nuevo.
alter publication supabase_realtime add table public.paquetes;
alter publication supabase_realtime add table public.identidades;

-- ============ Adjuntos: fotos y notas de voz (siempre cifrados desde el teléfono) ============
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('adjuntos', 'adjuntos', true, 3145728, array['application/octet-stream'])
on conflict (id) do update set public = true, file_size_limit = 3145728, allowed_mime_types = array['application/octet-stream'];

drop policy if exists "subir adjuntos enjambre" on storage.objects;
create policy "subir adjuntos enjambre" on storage.objects
  for insert to anon, authenticated
  with check (bucket_id = 'adjuntos');
-- Los archivos son ilegibles sin la llave, que viaja dentro del mensaje privado cifrado.

-- Opcional: borrar paquetes viejos cada hora (necesita la extensión pg_cron).
-- select cron.schedule('limpiar-paquetes', '0 * * * *',
--   $$ delete from public.paquetes where creado < now() - interval '2 days' $$);
-- select cron.schedule('limpiar-identidades', '30 * * * *',
--   $$ delete from public.identidades where actualizado < now() - interval '2 days' $$);


-- v8: grupos privados. Cada grupo usa un canal con nombre derivado de su código; el contenido va cifrado.
alter table public.identidades add column if not exists canal text;
create index if not exists identidades_canal_idx on public.identidades (canal);
create index if not exists paquetes_canal_para_idx on public.paquetes (canal, para);
