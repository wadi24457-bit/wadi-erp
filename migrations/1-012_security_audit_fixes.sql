-- ============================================================================
-- 012_security_audit_fixes.sql
-- Applied to project bfwsjxrwvagwijlemkuf (wadi-erp) on 2026-12-06.
-- Read-only audit on the same day found no anon surface and no permissive
-- policies; these are the fixes for the three findings it did find.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) profiles_update: drop the self-referential subquery.  [APPLIED]
--    Before: with check (... or (id = auth.uid() and role = (select role from
--    public.profiles where id = auth.uid())))
--    A policy on profiles that reads profiles raises 42P17 "infinite recursion
--    detected in policy for relation profiles" the first time a non-admin
--    updates their own row. The profiles_guard trigger from migration 011
--    already blocks role / permissions / is_active / deleted_at / created_by / id
--    changes, so the subquery was redundant.
-- ----------------------------------------------------------------------------
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using      (public.has_perm('users.manage') or id = auth.uid())
  with check (public.has_perm('users.manage') or id = auth.uid());

-- ----------------------------------------------------------------------------
-- 2a) Keep at least one active super_admin.  [APPLIED]
--     Protects against lockout: the last active super_admin cannot be demoted,
--     deactivated or deleted. Verified after applying: a demotion attempt was
--     refused with "keep at least one active super_admin" and rolled back.
-- ----------------------------------------------------------------------------
create or replace function public.keep_one_super_admin()
returns trigger language plpgsql security definer set search_path = public as $fn$
begin
  if (tg_op = 'UPDATE' and old.role = 'super_admin'
      and (new.role is distinct from 'super_admin' or new.is_active is false))
     or (tg_op = 'DELETE' and old.role = 'super_admin') then
    if not exists (select 1 from public.profiles
                   where role = 'super_admin' and is_active and deleted_at is null
                     and id <> old.id) then
      raise exception 'لازم يفضل مدير عام واحد على الأقل شغّال';
    end if;
  end if;
  return coalesce(new, old);
end $fn$;

drop trigger if exists keep_super_admin on public.profiles;
create trigger keep_super_admin before update or delete on public.profiles
for each row execute function public.keep_one_super_admin();

-- ----------------------------------------------------------------------------
-- 2b) users.manage must not reset or modify a super_admin / owner account.
--     [PREPARED, NOT DEPLOYED - this one is the admin-users edge function, not SQL]
--
--     admin-users runs with the service role, so auth.uid() is null inside it and
--     no policy or trigger can see who called. Patch, then:
--       supabase functions deploy admin-users
--
--     In create_user / update_user / reset_password, load the target first:
--
--       const { data: target } = await admin.from("profiles").select("role").eq("id", id).single();
--       const highRoles = ["super_admin", "owner"];
--       if (target && highRoles.includes(target.role) && me.role !== "super_admin")
--         return json({ error: "forbidden" }, 403);
--
--     and refuse assigning a role above the caller's own:
--
--       if (highRoles.includes(role) && me.role !== "super_admin")
--         return json({ error: "only super_admin can assign this role" }, 403);
--
--     Same guard for is_active / full_name / phone patches.
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- 3) Documents. NOT APPLIED - the owner has not chosen a model yet.
--    Today any active employee can list every attachment, open any file with a
--    signed URL, and delete any file in the `docs` bucket (attachments_read /
--    attachments_write / docs_read / docs_write / docs_delete are all
--    is_active_user() with no owner check). Paths are <owner_type>/<owner_id>/<ts>_<name>
--    and the only owner types in use are 'expense', 'invoice', 'shipment'.
--
--    OPTION (a) delete restricted to uploader or admin:
--      drop policy if exists docs_delete on storage.objects;
--      create policy docs_delete on storage.objects for delete to authenticated
--        using (bucket_id = 'docs' and public.is_active_user()
--               and (owner = auth.uid()::text or public.has_perm('settings.manage')));
--      drop policy if exists attachments_write on public.attachments;
--      create policy attachments_write on public.attachments for all to authenticated
--        using      (public.is_active_user() and (created_by = auth.uid() or public.has_perm('settings.manage')))
--        with check (public.is_active_user() and created_by = auth.uid());
--
--    OPTION (b) reads scoped per module (+ option a):
--      drop policy if exists attachments_read on public.attachments;
--      create policy attachments_read on public.attachments for select to authenticated
--        using (public.is_active_user() and (
--          public.has_perm('settings.manage')
--          or (owner_type = 'invoice'  and (public.has_perm('parties.view') or public.has_perm('inventory.view')))
--          or (owner_type = 'expense'  and public.has_perm('expenses.view'))
--          or (owner_type = 'shipment' and public.has_perm('trade.view'))));
--      drop policy if exists docs_read on storage.objects;
--      create policy docs_read on storage.objects for select to authenticated
--        using (bucket_id = 'docs' and public.is_active_user() and (
--          public.has_perm('settings.manage')
--          or (split_part(name,'/',1) = 'invoice'  and (public.has_perm('parties.view') or public.has_perm('inventory.view')))
--          or (split_part(name,'/',1) = 'expense'  and public.has_perm('expenses.view'))
--          or (split_part(name,'/',1) = 'shipment' and public.has_perm('trade.view'))));
--
--    OPTION (c) separate private hr-docs bucket gated on hr.view (+ option a):
--      insert into storage.buckets (id, name, public) values ('hr-docs','hr-docs',false) on conflict (id) do nothing;
--      create policy hr_docs_read   on storage.objects for select to authenticated using (bucket_id='hr-docs' and public.has_perm('hr.view'));
--      create policy hr_docs_insert on storage.objects for insert to authenticated with check (bucket_id='hr-docs' and public.has_perm('hr.manage'));
--      create policy hr_docs_delete on storage.objects for delete to authenticated
--        using (bucket_id='hr-docs' and (owner = auth.uid()::text or public.has_perm('hr.manage')));
--      drop policy if exists attachments_read on public.attachments;
--      create policy attachments_read on public.attachments for select to authenticated
--        using (public.is_active_user() and (owner_type <> 'employee' or public.has_perm('hr.view')));
--      -- app change: upload employee attachments to 'hr-docs' instead of 'docs'
--      -- files already under docs/employee/... stay readable until moved
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- PRODUCTION DRIFT NOTE (2026-12-06)
-- The live project has 32 tables in public; this repository has 31.
-- public.push_subscriptions exists in production only:
--   id uuid, user_id uuid, endpoint text, p256dh text, auth text, app text,
--   created_at timestamptz
-- RLS is on and its four policies are user-scoped (own_select / own_insert /
-- own_update / own_delete, all auth.uid() = user_id), so nothing leaks - but the
-- repo is missing the migration that created it. Commit that DDL here when the
-- original is available.
-- ----------------------------------------------------------------------------
