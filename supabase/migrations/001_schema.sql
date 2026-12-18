-- NyayaAI schema (Supabase / Postgres). Run in the SQL editor on a NEW project or branch first.
create type app_role as enum ('user','lawyer','admin_verification','admin_finance','admin_support','super_admin');
create type case_category as enum ('criminal','money','family','property','consumer','cyber');
create type lawyer_status as enum ('pending','verified','rejected','suspended');
create type request_status as enum ('sent','accepted','declined','countered','paid','completed','disputed','expired');

create table profiles(
  id uuid primary key references auth.users on delete cascade,
  role app_role not null default 'user',
  full_name text, phone text, language text default 'en',
  city text,                       -- nullable on purpose: location is optional
  created_at timestamptz default now());

create or replace function is_admin() returns boolean language sql stable security definer as
$$ select exists(select 1 from profiles where id=auth.uid() and role in ('admin_verification','admin_finance','admin_support','super_admin')) $$;
create or replace function has_role(r app_role) returns boolean language sql stable security definer as
$$ select exists(select 1 from profiles where id=auth.uid() and role=r) $$;

-- Deterministic classifier data. Editable by admins, no model involved.
create table category_keywords(
  id bigserial primary key, category case_category not null,
  term text not null, weight int not null check (weight between 1 and 3),
  lang text not null check (lang in ('en','hi','te')), unique(category,term));
insert into category_keywords(category,term,weight,lang) values
('criminal','arrest',3,'en'),('criminal','bail',3,'en'),('criminal','fir',3,'en'),('criminal','गिरफ्तार',3,'hi'),('criminal','जमानत',3,'hi'),('criminal','అరెస్ట్',3,'te'),('criminal','బెయిల్',3,'te'),
('money','cheque',3,'en'),('money','चेक बाउंस',3,'hi'),('money','బౌన్స్',3,'te'),('money','loan',2,'en'),
('family','divorce',3,'en'),('family','dowry',3,'en'),('family','तलाक',3,'hi'),('family','విడాకులు',3,'te'),
('property','eviction',3,'en'),('property','tenant',2,'en'),('property','जमीन',2,'hi'),('property','భూమి',2,'te'),
('consumer','refund',3,'en'),('consumer','रिफंड',3,'hi'),('consumer','రీఫండ్',3,'te'),
('cyber','phishing',3,'en'),('cyber','hacked',3,'en'),('cyber','हैक',3,'hi'),('cyber','సైబర్',3,'te');

-- Returns ranked categories. Client treats top as confident only if score>=3 and >=1.5x the next.
create or replace function classify_text(story text)
returns table(category case_category, score int) language sql stable as $$
  select k.category, sum(k.weight)::int from category_keywords k
  where position(lower(k.term) in lower(story))>0
  group by k.category order by 2 desc $$;

-- Leads: captured BEFORE location. Never stores the story text.
create table leads(
  id uuid primary key default gen_random_uuid(),
  phone text not null check (phone ~ '^[6-9][0-9]{9}$'),
  category case_category, city text, language text,
  consent boolean not null check (consent), source text,
  status text default 'new', created_at timestamptz default now());

create table lawyers(
  id uuid primary key references profiles on delete cascade,
  state_bar text not null, enrolment_no text not null, enrolment_year int,
  status lawyer_status not null default 'pending',
  categories case_category[] not null default '{}',
  cities text[] default '{}', languages text[] default '{en}',
  online_ok boolean default true, verified_until date,
  unique(state_bar, enrolment_no));
create table lawyer_documents(
  id uuid primary key default gen_random_uuid(), lawyer_id uuid references lawyers on delete cascade,
  kind text check (kind in ('enrolment','practice_cert','id','selfie','degree')), storage_path text not null);

-- Public view hides enrolment numbers and has no ratings or prices (Rule 36 caution).
create view public_lawyers as
  select l.id, p.full_name, l.categories, l.cities, l.languages, l.online_ok
  from lawyers l join profiles p on p.id=l.id where l.status='verified' and (l.verified_until is null or l.verified_until>=current_date);

create table requests(
  id uuid primary key default gen_random_uuid(),
  user_id uuid references profiles not null, lawyer_id uuid references lawyers,
  category case_category not null, mode text check (mode in ('online','nearby','outstation')) default 'online',
  city text, summary text, status request_status default 'sent', created_at timestamptz default now());
create table quotes(
  id uuid primary key default gen_random_uuid(), request_id uuid references requests on delete cascade,
  fee_paise bigint not null, travel_paise bigint default 0, stay_paise bigint default 0, created_at timestamptz default now());
create table payments(
  id uuid primary key default gen_random_uuid(), request_id uuid references requests,
  razorpay_order_id text unique, amount_paise bigint not null,
  escrow text check (escrow in ('held','released','refunded')) default 'held', created_at timestamptz default now());
create table audit_log(
  id bigserial primary key, actor uuid, action text not null, target text, at timestamptz default now());

alter table profiles enable row level security; alter table lawyers enable row level security;
alter table lawyer_documents enable row level security; alter table requests enable row level security;
alter table quotes enable row level security; alter table payments enable row level security;
alter table leads enable row level security; alter table audit_log enable row level security;
alter table category_keywords enable row level security;

create policy p_self on profiles for select using (id=auth.uid() or is_admin());
create policy p_upd on profiles for update using (id=auth.uid()) with check (role=(select role from profiles where id=auth.uid())); -- cannot self-promote
create policy kw_read on category_keywords for select using (true);
create policy kw_admin on category_keywords for all using (has_role('super_admin') or has_role('admin_support'));
create policy lead_ins on leads for insert to anon, authenticated with check (consent);
create policy lead_adm on leads for select using (is_admin());
create policy l_self on lawyers for select using (id=auth.uid() or has_role('admin_verification') or has_role('super_admin'));
create policy l_ins on lawyers for insert with check (id=auth.uid() and status='pending');
create policy l_ver on lawyers for update using (has_role('admin_verification'));
create policy d_own on lawyer_documents for all using (lawyer_id=auth.uid() or has_role('admin_verification'));
create policy r_party on requests for select using (user_id=auth.uid() or lawyer_id=auth.uid() or has_role('admin_support'));
create policy r_ins on requests for insert with check (user_id=auth.uid());
create policy r_lawyer on requests for update using (lawyer_id=auth.uid());
create policy q_party on quotes for select using (exists(select 1 from requests r where r.id=request_id and (r.user_id=auth.uid() or r.lawyer_id=auth.uid())));
create policy pay_fin on payments for select using (has_role('admin_finance') or exists(select 1 from requests r where r.id=request_id and r.user_id=auth.uid()));
create policy audit_su on audit_log for select using (has_role('super_admin'));

create index on lawyers using gin(categories); create index on lawyers using gin(cities);
create index on leads(created_at desc); create index on requests(user_id); create index on requests(lawyer_id);
