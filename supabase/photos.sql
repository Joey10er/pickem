-- Run this once in the SQL Editor to turn on profile photos. It works before or
-- after any other update file.

begin;

-- One small photo per player. The page shrinks it to 320 by 320 before saving.
create table public.photos (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  image text not null check (length(image) < 200000 and image ~ '^data:image/jpeg;base64,[A-Za-z0-9+/]+=*$')
);

revoke all on public.photos from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.photos to authenticated;
alter table public.photos enable row level security;
create policy "Your own photo" on public.photos for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

commit;

select 'Profile photos are on' as result;
