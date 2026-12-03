-- NULL for a service using space credentials, 'pending' for a member grant awaiting consent.
alter table services add column authorization text;
