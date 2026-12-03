-- Custom models through OpenAI-compatible providers (models.md section 1.1): each offered model with what it can do,
-- a display label, request headers, which spaces an organization provider is for, whether the endpoint serves
-- /v1/responses and whether it has a key at all. A secret header's value lives in the secret stores like the key;
-- `headers` holds its name only. `models` becomes a list of objects: `{ id, name, contextLength, maxOutputTokens,
-- tools, vision, reasoning, reasoningFormat, streaming, systemRole, price }`.
alter table model_providers add column label text;
alter table model_providers add column headers text not null default '[]';
alter table model_providers add column allowed_spaces text not null default '"all"';
alter table model_providers add column responses_api integer not null default 0;
alter table model_providers add column keyed integer not null default 1;
update model_providers set models = (select coalesce(json_group_array(json_object('id', value)), '[]') from json_each(model_providers.models));

-- Tokens used on providers' models, per space, model and day (UTC), for the usage views. `estimated_requests`
-- counts answers that reported no usage, whose tokens were estimated from the text.
create table provider_usage (
  space_id text not null,
  model text not null,
  provider text not null,
  day text not null,
  requests integer not null default 0,
  prompt_tokens integer not null default 0,
  completion_tokens integer not null default 0,
  estimated_requests integer not null default 0,
  primary key (space_id, model, day)
);
