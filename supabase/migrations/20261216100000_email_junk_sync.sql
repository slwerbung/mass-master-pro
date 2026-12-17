-- Spam-Ordner des Mailservers mitlesen: Der Server sortiert verdaechtige Mails schon vor dem Abruf in "Junk" –
-- der Assistent sah sie bisher nie. Jetzt werden sie geholt, aber NUR als Spam-Verdacht gespeichert:
-- keine KI, keine Automatik, kein Push, nicht unter "Zu entscheiden". Erst "Kein Spam" (email-mailbox `not_spam`)
-- verschiebt sie in den Posteingang und gibt sie zur normalen Verarbeitung frei.
alter table public.email_accounts
  add column if not exists junk_uidvalidity text,
  add column if not exists junk_last_uid bigint;

alter table public.email_messages
  add column if not exists spam_suspect boolean not null default false;

create index if not exists email_messages_spam_idx on public.email_messages (account_id, sent_at desc) where spam_suspect;
