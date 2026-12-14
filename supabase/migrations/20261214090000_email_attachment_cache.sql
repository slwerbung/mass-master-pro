-- KI-Mail-Assistent: Anhang-Speicher (Bucket email-attachments) ist nur noch ein Zwischenspeicher.
--
-- Die Originale liegen im Postfach (IMAP). Beim Abholen werden Anhaenge weiter kurz abgelegt (Verstehen, Weiterleiten an
-- Lexware, Vorschau), danach entfernt `email-retention` (pg_cron taeglich) alle Dateien, die aelter als
-- `email_config.attachment_cache_days` sind (Standard 3 Tage). Wer einen Anhang spaeter braucht (HERO-Upload, Dropbox, Weiterleiten,
-- „Anhaenge nachladen“), bekommt ihn ueber `_shared/email/attachmentsReload.ts` wieder aus dem Postfach.
-- Der Datensatz (Name, Groesse, Typ, Rolle, HERO-/Dropbox-Vermerk) bleibt; nur `storage_path` wird leer.
-- Die allgemeine Frist `retention_days` (Mailtexte, 180 Tage) bleibt unveraendert.

create or replace function public.email_attachment_cache_days() returns integer
language sql stable security definer set search_path = public as $$
  select greatest(1, coalesce((select (value #>> '{}')::integer from public.email_config where key = 'attachment_cache_days'), 3));
$$;

create or replace function public.email_retention_files(max_rows integer default 100)
returns table (id uuid, storage_path text)
language sql stable security definer set search_path = public as $$
  select a.id, a.storage_path
    from public.email_attachments a
    join public.email_messages m on m.id = a.message_id
   where a.storage_path is not null
     and (coalesce(m.sent_at, m.created_at) < public.email_retention_cutoff()
          or a.created_at < now() - make_interval(days => public.email_attachment_cache_days()))
   order by a.created_at
   limit greatest(1, least(max_rows, 1000));
$$;

revoke all on function public.email_attachment_cache_days() from public, anon, authenticated;
revoke all on function public.email_retention_files(integer) from public, anon, authenticated;
