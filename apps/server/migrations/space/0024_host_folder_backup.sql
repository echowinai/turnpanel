-- "Back up this folder" per shared host folder (backups.md section 4): off by default. When on, the folder is in
-- every restore point of the space's node at shares/<spaceId>/<folderId>/.
alter table host_folders add column backup integer not null default 0;
