create table if not exists sources (
  id text primary key,
  name text not null,
  kind text not null,
  summary text not null default '',
  status text not null default 'idle',
  last_seen timestamptz,
  last_error text not null default ''
);

create table if not exists signals (
  id text primary key,
  source_id text not null references sources (id),
  title text not null,
  body text not null default '',
  level text not null default 'info',
  payload text not null default '{}',
  sample boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists signals_source_updated
  on signals (source_id, updated_at desc);

create index if not exists signals_updated
  on signals (updated_at desc);
