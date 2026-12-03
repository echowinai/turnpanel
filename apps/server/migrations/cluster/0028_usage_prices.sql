-- Price versions are immutable; usage projections freeze the chosen version.
create table usage_prices (
  model text not null, speed text not null, effective_at text not null, rates text not null, source text not null,
  primary key (model, speed, effective_at)
);
