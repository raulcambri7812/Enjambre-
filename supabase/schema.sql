-- Tabla de mensajes para el modo Internet de Malla Chat.
-- Ejecutar una vez en el SQL Editor de tu proyecto de Supabase.

create table if not exists public.mensajes (
  id      bigint generated always as identity primary key,
  msg_id  text   not null unique,                       -- ID del mensaje (igual en Bluetooth e Internet)
  canal   text   not null default 'general' check (char_length(canal) between 1 and 32),
  nick    text   not null check (char_length(nick) between 1 and 24),
  texto   text   not null check (char_length(texto) between 1 and 500),
  ts      bigint not null,                              -- hora del emisor (ms)
  origen  text   not null default 'internet' check (origen in ('internet', 'bluetooth')),
  creado  timestamptz not null default now()
);

create index if not exists mensajes_canal_id_idx on public.mensajes (canal, id desc);

alter table public.mensajes enable row level security;

drop policy if exists "leer mensajes" on public.mensajes;
create policy "leer mensajes" on public.mensajes
  for select to anon, authenticated using (true);

drop policy if exists "enviar mensajes" on public.mensajes;
create policy "enviar mensajes" on public.mensajes
  for insert to anon, authenticated with check (true);

-- Sin update ni delete para nadie desde la app.

-- Realtime: avisa a todos los teléfonos cuando entra un mensaje nuevo.
alter publication supabase_realtime add table public.mensajes;

-- Opcional: borrar mensajes de más de 2 días (necesita la extensión pg_cron).
-- select cron.schedule('limpiar-mensajes', '0 * * * *',
--   $$ delete from public.mensajes where creado < now() - interval '2 days' $$);
