-- Dateien in Cloudflare R2: Verzeichnis, welche Pfade von `project-files` dort liegen.
--
-- Der Bucket `project-files` in Supabase bleibt als Rueckfall bestehen. Die DB-Zeilen
-- speichern nur `storage_path`; ob eine Datei in R2 oder noch in Supabase liegt, steht
-- hier. file-store liefert fuer Pfade in dieser Tabelle einen R2-Link, sonst den
-- bisherigen Supabase-Link. So ist die Reihenfolge von Umzug und Code-Update egal.
create table if not exists public.r2_objects (
  path        text primary key,
  size        bigint not null default 0,
  created_at  timestamptz not null default now()
);

alter table public.r2_objects enable row level security;
-- Nur service_role (Edge Function). Kein Zugriff fuer anon/authenticated.
revoke all on public.r2_objects from public, anon, authenticated;
grant all on public.r2_objects to service_role;

-- Bericht ueber verwaiste Dateien kennt jetzt beide Speicher. Dateien, die in R2 liegen,
-- werden aus r2_objects gelesen (storage.objects kennt sie nicht mehr).
create or replace function public.storage_orphans()
returns table(name text, size bigint, created_at timestamptz, folder text)
language sql stable security definer set search_path = public, storage as $$
  with refs as (
    select storage_path p from public.location_images
    union select annotated_path from public.detail_images union select original_path from public.detail_images
    union select storage_path from public.vehicle_images
    union select storage_path from public.vehicle_measured_images union select original_storage_path from public.vehicle_measured_images
    union select storage_path from public.location_pdfs
    union select storage_path from public.vehicle_layouts
    union select storage_path from public.project_layouts
    union select storage_path from public.floor_plans
    union select storage_path from public.customer_uploads
    union select jsonb_array_elements_text(case when jsonb_typeof(inspiration_paths::jsonb) = 'array' then inspiration_paths::jsonb else '[]'::jsonb end)
      from public.vehicle_design_briefings
  ),
  files as (
    select so.name, coalesce((so.metadata->>'size')::bigint, 0) as size, so.created_at
    from storage.objects so
    where so.bucket_id = 'project-files'
      and not exists (select 1 from public.r2_objects r where r.path = so.name)
    union all
    select r.path, r.size, r.created_at from public.r2_objects r
  )
  select f.name, f.size, f.created_at, split_part(f.name, '/', 1)
  from files f
  where f.created_at < now() - interval '7 days'
    and split_part(f.name, '/', 1) <> 'meeting-audio'
    and not exists (select 1 from refs where refs.p = f.name)
    and not (
      f.name ~ '^images/[0-9a-f-]{36}/(annotated|original)$'
      and exists (select 1 from public.locations l where l.id = split_part(f.name, '/', 2)::uuid)
    );
$$;
revoke all on function public.storage_orphans() from public, anon, authenticated;
grant all on function public.storage_orphans() to service_role;

-- Speicheruebersicht: Objekte aus beiden Speichern.
create or replace function public.storage_objects_report()
returns table(name text, size bigint, created_at timestamptz, project_id uuid)
language sql stable security definer set search_path = public, storage as $$
  with o as (
    select x.name, x.size, x.created_at, split_part(x.name, '/', 1) as top, split_part(x.name, '/', 2) as seg2
    from (
      select so.name, coalesce((so.metadata->>'size')::bigint, 0) as size, so.created_at
      from storage.objects so
      where so.bucket_id = 'project-files'
        and not exists (select 1 from public.r2_objects r where r.path = so.name)
      union all
      select r.path, r.size, r.created_at from public.r2_objects r
    ) x
  )
  select o.name, o.size, o.created_at,
    coalesce(
      case when o.top in ('vehicle-images','vehicle-measured','vehicle-measured-images','vehicle-layouts','floor-plans','meeting-audio','layouts','customer-uploads','design-briefings')
             and o.seg2 ~ '^[0-9a-f-]{36}$' then (select p.id from public.projects p where p.id = o.seg2::uuid) end,
      case when o.top in ('images','pdfs','detail-images') and o.seg2 ~ '^[0-9a-f-]{36}$'
           then (select l.project_id from public.locations l where l.id = o.seg2::uuid) end
    ) as project_id
  from o;
$$;
revoke all on function public.storage_objects_report() from public, anon, authenticated;
grant execute on function public.storage_objects_report() to service_role;

-- Umzug: Objekte des Supabase-Buckets, die noch nicht in R2 liegen (nur service_role; file-store `migrate`).
create or replace function public.r2_pending_objects(max_rows int default 20)
returns table(name text, size bigint, mime text)
language sql stable security definer set search_path = public, storage as $$
  select so.name, coalesce((so.metadata->>'size')::bigint, 0), so.metadata->>'mimetype'
  from storage.objects so
  where so.bucket_id = 'project-files'
    and coalesce((so.metadata->>'size')::bigint, 0) <= 40 * 1024 * 1024
    and not exists (select 1 from public.r2_objects r where r.path = so.name)
  order by so.created_at
  limit greatest(1, least(max_rows, 50));
$$;
revoke all on function public.r2_pending_objects(int) from public, anon, authenticated;
grant execute on function public.r2_pending_objects(int) to service_role;

create or replace function public.r2_pending_count()
returns bigint
language sql stable security definer set search_path = public, storage as $$
  select count(*) from storage.objects so
  where so.bucket_id = 'project-files'
    and coalesce((so.metadata->>'size')::bigint, 0) <= 40 * 1024 * 1024
    and not exists (select 1 from public.r2_objects r where r.path = so.name);
$$;
revoke all on function public.r2_pending_count() from public, anon, authenticated;
grant execute on function public.r2_pending_count() to service_role;
