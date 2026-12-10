-- Run this once in Supabase: SQL Editor > New query > paste > Run
create table config (id int primary key, data jsonb not null default '{}');
create table downloads (id int primary key, count bigint not null default 0);
insert into config values (1, '{}');
insert into downloads values (1, 0);
alter table config enable row level security;
alter table downloads enable row level security;
create policy "anyone reads config" on config for select using (true);
create policy "admin edits config" on config for update to authenticated using (true);
create policy "anyone reads count" on downloads for select using (true);
-- +1 per real button click; visitors can only add 1, never set a number
create function add_download() returns void language sql security definer as
$$ update downloads set count = count + 1 where id = 1; $$;
grant execute on function add_download() to anon, authenticated;
