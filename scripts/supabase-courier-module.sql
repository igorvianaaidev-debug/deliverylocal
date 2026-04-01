-- Módulo de entregadores (motoboy) + vinculação em pedidos + RLS
-- Execute no SQL Editor do Supabase (Primary Database / role postgres).

begin;

-- 1) Tabela de entregadores
create table if not exists public.couriers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users(id) on delete cascade,
  name text not null,
  email text not null unique,
  phone text,
  vehicle text,
  area text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2) Campos extras em orders (auditoria e atribuição)
alter table public.orders
  add column if not exists courier_id uuid references public.couriers(id) on delete set null,
  add column if not exists courier_name text,
  add column if not exists courier_email text,
  add column if not exists assigned_at timestamptz,
  add column if not exists assigned_by text,
  add column if not exists delivered_by text;

-- 3) Campos extras em order_tracking
alter table public.order_tracking
  add column if not exists courier_id uuid references public.couriers(id) on delete set null;

-- 4) Trigger de updated_at (couriers)
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_couriers_updated_at on public.couriers;
create trigger trg_couriers_updated_at
before update on public.couriers
for each row execute procedure public.touch_updated_at();

-- 5) Helpers de role
create or replace function public.is_admin_user()
returns boolean
language sql
stable
as $$
  select
    coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
    or lower(coalesce(auth.jwt() ->> 'email', '')) in ('igor.vianaaidev@gmail.com');
$$;

create or replace function public.current_courier_id()
returns uuid
language sql
stable
as $$
  select c.id
  from public.couriers c
  where c.user_id = auth.uid()
     or lower(c.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  limit 1;
$$;

-- 6) RLS
alter table public.couriers enable row level security;

drop policy if exists couriers_select_admin_or_self on public.couriers;
create policy couriers_select_admin_or_self
on public.couriers for select
to authenticated
using (
  public.is_admin_user()
  or user_id = auth.uid()
  or lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
);

drop policy if exists couriers_insert_admin on public.couriers;
create policy couriers_insert_admin
on public.couriers for insert
to authenticated
with check (public.is_admin_user());

drop policy if exists couriers_update_admin on public.couriers;
create policy couriers_update_admin
on public.couriers for update
to authenticated
using (public.is_admin_user())
with check (public.is_admin_user());

drop policy if exists couriers_delete_admin on public.couriers;
create policy couriers_delete_admin
on public.couriers for delete
to authenticated
using (public.is_admin_user());

alter table public.orders enable row level security;

drop policy if exists orders_select_owner_or_admin_or_courier on public.orders;
create policy orders_select_owner_or_admin_or_courier
on public.orders for select
to authenticated
using (
  public.is_admin_user()
  or lower(coalesce(email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or courier_id = public.current_courier_id()
  or lower(coalesce(courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
);

drop policy if exists orders_update_admin_or_assigned_courier on public.orders;
create policy orders_update_admin_or_assigned_courier
on public.orders for update
to authenticated
using (
  public.is_admin_user()
  or courier_id = public.current_courier_id()
  or lower(coalesce(courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
)
with check (
  public.is_admin_user()
  or courier_id = public.current_courier_id()
  or lower(coalesce(courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
);

alter table public.order_tracking enable row level security;

drop policy if exists tracking_select_owner_admin_courier on public.order_tracking;
create policy tracking_select_owner_admin_courier
on public.order_tracking for select
to authenticated
using (
  public.is_admin_user()
  or exists (
    select 1
    from public.orders o
    where o.id = order_tracking.order_id
      and (
        lower(coalesce(o.email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
        or o.courier_id = public.current_courier_id()
        or lower(coalesce(o.courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
      )
  )
);

drop policy if exists tracking_write_admin_or_assigned_courier on public.order_tracking;
create policy tracking_write_admin_or_assigned_courier
on public.order_tracking for update
to authenticated
using (
  public.is_admin_user()
  or courier_id = public.current_courier_id()
  or exists (
    select 1
    from public.orders o
    where o.id = order_tracking.order_id
      and (
        o.courier_id = public.current_courier_id()
        or lower(coalesce(o.courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
      )
  )
)
with check (
  public.is_admin_user()
  or courier_id = public.current_courier_id()
  or exists (
    select 1
    from public.orders o
    where o.id = order_tracking.order_id
      and (
        o.courier_id = public.current_courier_id()
        or lower(coalesce(o.courier_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
      )
  )
);

drop policy if exists tracking_insert_admin_or_assigned_courier on public.order_tracking;
create policy tracking_insert_admin_or_assigned_courier
on public.order_tracking for insert
to authenticated
with check (
  public.is_admin_user()
  or courier_id = public.current_courier_id()
);

commit;

