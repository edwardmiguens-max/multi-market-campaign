-- Shared Monday shipped sales feed
-- WMX index uploads Excel → Supabase; Atlantic / Warner indexes pull the same feed.
-- Project: obrjpgucgcrclukkvook
-- Applied via migration shipped_sales_feed_shared (2026-11-30).

create table if not exists public.shipped_sales_feed (
  id text primary key default 'latest',
  uploaded_at timestamptz not null default now(),
  source_filename text,
  row_count int not null default 0,
  chunk_count int not null default 0,
  note text
);

create table if not exists public.shipped_sales_feed_chunks (
  feed_id text not null references public.shipped_sales_feed(id) on delete cascade,
  chunk_index int not null,
  rows jsonb not null,
  primary key (feed_id, chunk_index)
);

create index if not exists shipped_sales_feed_chunks_feed_idx
  on public.shipped_sales_feed_chunks (feed_id, chunk_index);

alter table public.shipped_sales_feed enable row level security;
alter table public.shipped_sales_feed_chunks enable row level security;

drop policy if exists "shipped_sales_feed anon all" on public.shipped_sales_feed;
create policy "shipped_sales_feed anon all" on public.shipped_sales_feed
  for all using (true) with check (true);

drop policy if exists "shipped_sales_feed_chunks anon all" on public.shipped_sales_feed_chunks;
create policy "shipped_sales_feed_chunks anon all" on public.shipped_sales_feed_chunks
  for all using (true) with check (true);

grant select, insert, update, delete on table public.shipped_sales_feed to anon, authenticated, service_role;
grant select, insert, update, delete on table public.shipped_sales_feed_chunks to anon, authenticated, service_role;
