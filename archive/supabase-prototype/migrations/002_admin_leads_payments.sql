-- 002: admin verification, lead abuse control, consent, hearings, complaints, escrow release.
create table consent_log(id bigserial primary key, user_id uuid, phone text, purpose text not null, text_version text not null, at timestamptz default now());
alter table consent_log enable row level security;
create policy cl_admin on consent_log for select using (is_admin());
create policy cl_ins on consent_log for insert to anon, authenticated with check (true);

-- Lead spam control: max 3 leads per phone per hour.
create or replace function leads_rate_limit() returns trigger language plpgsql as $$
begin
  if (select count(*) from leads where phone=new.phone and created_at>now()-interval '1 hour')>=3 then
    raise exception 'Too many requests for this number. Try again later.'; end if;
  return new; end $$;
create trigger trg_leads_rate before insert on leads for each row execute function leads_rate_limit();

-- Admin verification decision. Only admin_verification or super_admin. Always audited.
create or replace function admin_review_lawyer(p_lawyer uuid, p_decision lawyer_status, p_note text default null)
returns void language plpgsql security definer set search_path=public as $$
begin
  if not (has_role('admin_verification') or has_role('super_admin')) then raise exception 'Not allowed'; end if;
  if p_decision not in ('verified','rejected','suspended') then raise exception 'Bad decision'; end if;
  update lawyers set status=p_decision,
    verified_until = case when p_decision='verified' then current_date+365 else null end where id=p_lawyer;
  if p_decision='verified' then update profiles set role='lawyer' where id=p_lawyer and role='user'; end if;
  insert into audit_log(actor,action,target) values(auth.uid(),'lawyer_'||p_decision||coalesce(': '||p_note,''),p_lawyer::text);
end $$;

-- Yearly re-verification. Schedule daily with pg_cron: select cron.schedule('expire-lawyers','0 2 * * *','select expire_lawyers()');
create or replace function expire_lawyers() returns int language sql security definer set search_path=public as $$
  with u as (update lawyers set status='suspended' where status='verified' and verified_until<current_date returning 1) select count(*)::int from u $$;

-- Role changes are always audited.
create or replace function audit_role_change() returns trigger language plpgsql security definer as $$
begin if new.role is distinct from old.role then
  insert into audit_log(actor,action,target) values(auth.uid(),'role_change:'||old.role||'>'||new.role,new.id::text); end if; return new; end $$;
create trigger trg_role_audit after update on profiles for each row execute function audit_role_change();

create table hearings(id uuid primary key default gen_random_uuid(), request_id uuid references requests on delete cascade,
  hearing_on date not null, note text, reminded boolean default false);
alter table hearings enable row level security;
create policy h_party on hearings for select using (exists(select 1 from requests r where r.id=request_id and (r.user_id=auth.uid() or r.lawyer_id=auth.uid())));
create policy h_lawyer on hearings for all using (exists(select 1 from requests r where r.id=request_id and r.lawyer_id=auth.uid()));

-- Private feedback and complaints: users write, only admins read. No public ratings.
create table feedback(id uuid primary key default gen_random_uuid(), request_id uuid references requests, user_id uuid default auth.uid(), kind text check (kind in ('feedback','complaint')), body text not null, created_at timestamptz default now());
alter table feedback enable row level security;
create policy f_ins on feedback for insert with check (user_id=auth.uid());
create policy f_admin on feedback for select using (has_role('admin_support') or has_role('super_admin'));

-- Escrow release only for completed requests, by finance admins.
create or replace function release_payment(p_payment uuid) returns void language plpgsql security definer set search_path=public as $$
begin
  if not has_role('admin_finance') then raise exception 'Not allowed'; end if;
  if not exists(select 1 from payments p join requests r on r.id=p.request_id where p.id=p_payment and p.escrow='held' and r.status='completed') then
    raise exception 'Payment not releasable'; end if;
  update payments set escrow='released' where id=p_payment;
  insert into audit_log(actor,action,target) values(auth.uid(),'escrow_release',p_payment::text);
end $$;
