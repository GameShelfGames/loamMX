-- Loam MX leaderboard. Paste all of this into the Supabase SQL Editor and press Run.
-- The first run resets the board, because the tracks changed. Running it again later keeps everyone's laps.

-- The old board goes.
drop function if exists public.loam_submit(text, uuid, text, integer, text);
drop function if exists public.loam_top(text, uuid);
drop function if exists public.loam_records();
drop view if exists public.loam_best;
drop table if exists public.loam_laps;

-- The new board. "rider" is the name in small letters without spaces or symbols, and there can only ever be one row
-- for each rider on each track. The database itself refuses a second one.
create table if not exists public.loam_times (
  track      text        not null,
  rider      text        not null,
  name       text        not null,
  ms         integer     not null,   -- best lap in thousandths of a second
  bike       text        not null,
  player     uuid        not null,   -- a private id kept in the browser that set the lap, never shown to anyone
  created_at timestamptz not null default now(),
  set_at     timestamptz not null default now(),
  primary key (track, rider)
);
create index if not exists loam_times_fast on public.loam_times (track, ms, set_at);
create index if not exists loam_times_player on public.loam_times (player);

-- Nobody can touch the table directly. Everything goes through the functions below.
alter table public.loam_times enable row level security;
revoke all on public.loam_times from anon, authenticated;

create or replace function public.loam_rider(p_name text)
returns text language sql immutable set search_path = '' as $$
  select coalesce(nullif(lower(regexp_replace(coalesce(p_name, ''), '[^[:alnum:]]', '', 'g')), ''), lower(btrim(coalesce(p_name, ''))));
$$;

-- Send in a best lap. A faster lap replaces the rider's old one, a slower lap changes nothing.
create or replace function public.loam_submit(p_track text, p_player uuid, p_name text, p_ms integer, p_bike text, p_layout integer default 1)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_name  text := left(btrim(regexp_replace(coalesce(p_name, ''), '[^[:alnum:] _.''-]', '', 'g')), 14);
  v_rider text := public.loam_rider(v_name);
  v_min   integer; v_ms integer; v_at timestamptz;
begin
  if p_layout is distinct from 2 then raise exception 'This lap is from an old version of the tracks. Refresh the page'; end if;
  select m into v_min from (values
    ('pine', 44000), ('mesa', 35000), ('frost', 49000), ('bowl', 41000), ('timber', 96000),
    ('coyote', 80000), ('salt', 51000), ('polar', 74000), ('volt', 66000), ('pit', 29000)
  ) as t(id, m) where id = p_track;
  if v_min is null then raise exception 'Unknown track'; end if;
  if p_player is null then raise exception 'Missing player'; end if;
  if v_name = '' then raise exception 'Missing name'; end if;
  if p_ms is null or p_ms < v_min or p_ms > 900000 then raise exception 'That lap time is not possible'; end if;
  if p_bike is null or p_bike not in ('k125', 'k250', 'h350', 'volt', 'f450') then raise exception 'Unknown bike'; end if;
  if not exists (select 1 from public.loam_times where track = p_track and rider = v_rider)
     and (select count(*) from public.loam_times where created_at > now() - interval '1 minute') >= 120
  then raise exception 'Too many new laps, try again in a minute'; end if;

  -- Changed your name? Your laps move to the new name, so the old name does not stay behind as a second entry.
  insert into public.loam_times as t (track, rider, name, ms, bike, player, created_at, set_at)
    select distinct on (o.track) o.track, v_rider, v_name, o.ms, o.bike, o.player, o.created_at, o.set_at
    from public.loam_times o where o.player = p_player and o.rider <> v_rider order by o.track, o.ms, o.set_at
  on conflict (track, rider) do update set ms = excluded.ms, bike = excluded.bike, player = excluded.player, set_at = excluded.set_at
    where excluded.ms < t.ms;
  delete from public.loam_times where player = p_player and rider <> v_rider;

  insert into public.loam_times as t (track, rider, name, ms, bike, player)
  values (p_track, v_rider, v_name, p_ms, p_bike, p_player)
  on conflict (track, rider) do update set ms = excluded.ms, bike = excluded.bike, player = excluded.player, name = excluded.name, set_at = now()
    where excluded.ms < t.ms;

  select ms, set_at into v_ms, v_at from public.loam_times where track = p_track and rider = v_rider;
  return json_build_object('ms', v_ms,
    'rank', (select count(*) + 1 from public.loam_times where track = p_track and (ms, set_at, rider) < (v_ms, v_at, v_rider)),
    'total', (select count(*) from public.loam_times where track = p_track));
end $$;

-- The board for one track, fastest first. "me" marks the row of the player who is asking.
create or replace function public.loam_top(p_track text, p_player uuid default null, p_name text default null)
returns json language sql stable security definer set search_path = '' as $$
  with r as (select row_number() over (order by ms, set_at, rider) as pos, name, ms, bike,
                    coalesce(player = p_player, false) or coalesce(p_name <> '' and rider = public.loam_rider(p_name), false) as me
             from public.loam_times where track = p_track)
  select json_build_object('total', (select count(*) from r),
    'rows', coalesce((select json_agg(json_build_object('pos', pos, 'name', name, 'ms', ms, 'bike', bike, 'me', me) order by pos)
                      from r where pos <= 500 or me), '[]'::json));
$$;

-- The fastest lap on every track.
create or replace function public.loam_records()
returns json language sql stable security definer set search_path = '' as $$
  select coalesce(json_object_agg(track, json_build_object('name', name, 'ms', ms, 'bike', bike)), '{}'::json)
  from (select distinct on (track) track, name, ms, bike from public.loam_times order by track, ms, set_at, rider) q;
$$;

revoke all on function public.loam_rider(text), public.loam_submit(text, uuid, text, integer, text, integer), public.loam_top(text, uuid, text), public.loam_records() from public, anon, authenticated;
grant execute on function public.loam_submit(text, uuid, text, integer, text, integer), public.loam_top(text, uuid, text), public.loam_records() to anon, authenticated;
notify pgrst, 'reload schema';
