-- 011_security_self_service_guards.sql
-- Applied live to project bfwsjxrwvagwijlemkuf on 2026-12-04 (also recorded in repo as migration 011).

-- 1) Stop a signed-in user from escalating their own profile row.
--    Before: profiles_update only pinned `role`, so any authenticated user could PATCH
--    their own profiles row and set permissions {"users.manage":true} (or flip is_active /
--    deleted_at), which has_perm() honours before the role defaults.
create or replace function public.profiles_self_update_guard()
returns trigger language plpgsql security definer set search_path = public as $fn$
begin
  if auth.uid() is null then return new; end if;              -- service role / SQL editor
  if public.has_perm('users.manage') then return new; end if; -- real user managers
  if new.role is distinct from old.role
     or new.permissions is distinct from old.permissions
     or new.is_active is distinct from old.is_active
     or new.deleted_at is distinct from old.deleted_at
     or new.created_by is distinct from old.created_by
     or new.id is distinct from old.id then
    raise exception 'protected profile fields (role, permissions, active state) require users.manage'
      using errcode = '42501';
  end if;
  return new;
end $fn$;

drop trigger if exists profiles_guard on public.profiles;
create trigger profiles_guard before update on public.profiles
for each row execute function public.profiles_self_update_guard();

-- 2) Storage bucket "docs" (private): attachments were readable/writable/deletable by
--    ANY authenticated account, including deactivated ones. Require an active user.
drop policy if exists docs_read on storage.objects;
create policy docs_read on storage.objects for select to authenticated
  using (bucket_id = 'docs'::text and public.is_active_user());

drop policy if exists docs_write on storage.objects;
create policy docs_write on storage.objects for insert to authenticated
  with check (bucket_id = 'docs'::text and public.is_active_user());

drop policy if exists docs_delete on storage.objects;
create policy docs_delete on storage.objects for delete to authenticated
  using (bucket_id = 'docs'::text and public.is_active_user());
