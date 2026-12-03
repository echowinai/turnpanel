-- Linked spaces serve every user and job in their source space. Keep their keys and ciphertext intact.
update secrets set scope = 'space', user_id = null
where scope = 'person' and name in (
  select 'integration.' || id || '.key' from integrations where target = 'turnpanel_space'
);
update integrations set owner = 'space' where target = 'turnpanel_space';
