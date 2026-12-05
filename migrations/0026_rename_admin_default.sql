-- The admin's built-in name becomes "Agents Admin", after the channel it answers
-- in. 0001 seeded "Admin Agent", and a migration that has run is never edited, so
-- the rename lands here.
--
-- Data only: the column exists on both sides of it, so the Worker before and
-- after both read it correctly. It renames only the seeded value, so a row that
-- says anything else keeps it. The name the admin chooses for itself is not this
-- row: it is `admin_display_name` in config, written by `self_set_display_name`,
-- and wherever the admin posts it wins over the row.
UPDATE `agents` SET `display_name` = 'Agents Admin', `updated_at` = unixepoch()
WHERE `name` = 'admin' AND `display_name` = 'Admin Agent';
