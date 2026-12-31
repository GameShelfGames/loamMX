-- Loam MX leaderboard. Paste all of this into the Supabase SQL Editor and press Run. Safe to run again.

create table if not exists public.loam_laps (
  track      text        not null,
  player     uuid        not null,   -- a private id kept in each player's browser, never shown to anyone
  name       text        not null,
  ms         integer     not null,   -- best lap in thousandths of a second
  bike       text        not null,
  created_at timestamptz not null default now(),
  set_at     timestamptz not null default now(),
  primary key (track, player)
);
create index if not exists loam_laps_fast on public.loam_laps (track, ms, set_at);

-- Nobody can touch the table directly. Everything goes through the three functions below.
alter table public.loam_laps enable row level security;
revoke all on public.loam_laps from anon, authenticated;

-- One line per rider name on each track: their fastest lap, whatever bike or device it was set on. "Turbo" and "turbo" are the same rider.
create or replace view public.loam_best with (security_invoker = true) as
  select distinct on (track, lower(name)) track, lower(name) as rider, name, ms, bike, set_at, player
  from public.loam_laps order by track, lower(name), ms, set_at, player;
revoke all on public.loam_best from anon, authenticated;

-- Send in a best lap. Keeps only each player's fastest, and turns away laps that are not possible.
create or replace function public.loam_submit(p_track text, p_player uuid, p_name text, p_ms integer, p_bike text)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_name text := left(btrim(regexp_replace(coalesce(p_name, ''), '[^[:alnum:] _.''-]', '', 'g')), 14);
  v_min  integer; v_ms integer; v_at timestamptz; v_who uuid;
begin
  select m into v_min from (values
    ('pine', 44000), ('mesa', 35000), ('frost', 49000), ('bowl', 41000), ('timber', 96000),
    ('coyote', 80000), ('salt', 51000), ('polar', 74000), ('volt', 66000), ('pit', 29000)
  ) as t(id, m) where id = p_track;
  if v_min is null then raise exception 'Unknown track'; end if;
  if p_player is null then raise exception 'Missing player'; end if;
  if v_name = '' then raise exception 'Missing name'; end if;
  if p_ms is null or p_ms < v_min or p_ms > 900000 then raise exception 'That lap time is not possible'; end if;
  if p_bike is null or p_bike not in ('k125', 'k250', 'h350', 'volt', 'f450') then raise exception 'Unknown bike'; end if;
  if not exists (select 1 from public.loam_laps where track = p_track and player = p_player)
     and (select count(*) from public.loam_laps where created_at > now() - interval '1 minute') >= 120
  then raise exception 'Too many new laps, try again in a minute'; end if;

  insert into public.loam_laps as l (track, player, name, ms, bike)
  values (p_track, p_player, v_name, p_ms, p_bike)
  on conflict (track, player) do update set ms = excluded.ms, bike = excluded.bike, set_at = now() where excluded.ms < l.ms;
  update public.loam_laps set name = v_name where player = p_player and name <> v_name;

  select ms, set_at, player into v_ms, v_at, v_who from public.loam_best where track = p_track and rider = lower(v_name);
  return json_build_object('ms', v_ms,
    'rank', (select count(*) + 1 from public.loam_best where track = p_track and (ms, set_at, player) < (v_ms, v_at, v_who)),
    'total', (select count(*) from public.loam_best where track = p_track));
end $$;

-- The board for one track, fastest first. "me" marks the rows of the player who is asking.
create or replace function public.loam_top(p_track text, p_player uuid default null)
returns json language sql stable security definer set search_path = '' as $$
  with r as (select row_number() over (order by ms, set_at, player) as pos, name, ms, bike,
                    rider in (select lower(name) from public.loam_laps where player = p_player) as me
             from public.loam_best where track = p_track)
  select json_build_object('total', (select count(*) from r),
    'rows', coalesce((select json_agg(json_build_object('pos', pos, 'name', name, 'ms', ms, 'bike', bike, 'me', coalesce(me, false)) order by pos)
                      from r where pos <= 500 or me), '[]'::json));
$$;

-- The fastest lap on every track.
create or replace function public.loam_records()
returns json language sql stable security definer set search_path = '' as $$
  select coalesce(json_object_agg(track, json_build_object('name', name, 'ms', ms, 'bike', bike)), '{}'::json)
  from (select distinct on (track) track, name, ms, bike from public.loam_best order by track, ms, set_at, player) q;
$$;

revoke all on function public.loam_submit(text, uuid, text, integer, text), public.loam_top(text, uuid), public.loam_records() from public;
grant execute on function public.loam_submit(text, uuid, text, integer, text), public.loam_top(text, uuid), public.loam_records() to anon, authenticated;
notify pgrst, 'reload schema';
