-- A space's default is a harness and that harness's model together (docs/specs/data-schemas.md section 3), replacing
-- the separate default harness and default model. The old default model was a TurnPanel model, so it carries over
-- only when the default harness was pi (or none was set, which meant pi).
insert into space_settings (key, value)
select 'default_harness_model',
       json_object(
         'harness', coalesce(json_extract(h.value, '$'), 'pi'),
         'model', case when coalesce(json_extract(h.value, '$'), 'pi') = 'pi' then json_extract(m.value, '$') end
       )
from (select 1)
left join space_settings h on h.key = 'default_harness'
left join space_settings m on m.key = 'default_model'
where h.key is not null or m.key is not null;

delete from space_settings where key in ('default_harness', 'default_model');
