-- Collapse the two workspaces into the one scope the gatekeeper now has.
--
-- Data only: no table, column or index changes. That is deliberate and it is
-- what makes this migration safe to apply over the running Worker, which the
-- deploy does — migrations are applied *before* the new version is published, so
-- every statement here has to read correctly to the code on both sides of it.
-- The release that drops `workspaces`, `workspace_admins` and the three
-- `workspace_id` columns is a later one, once no deployed code reads them.
--
-- What this does, in the order it matters:
--
--   1. Carries the admin channel forward as `admin_channel_id`. The new code
--      resolves the admin channel from this key, so without it nobody could
--      administer anything until the nightly reconcile resolved the channel by
--      name. The old code never reads the key, so it sees an extra row and
--      carries on.
--
--   2. Deletes every config row outside scope 0, which is what retires the
--      workspace-1 admin instance: its `admin_display_name` and `admin_icon_url`
--      are the only state it had outside its own Durable Objects. After this the
--      store holds exactly one scope, so the later migration's rebuild can copy
--      `WHERE workspace_id = 0` and its guard against discarding a second scope
--      is a true statement rather than a hope.
--
--   3. Clears the avatar URLs. Every stored one is `/icons/{workspace}/…`, a path
--      shape the new route no longer serves, and the bytes behind them are in
--      per-workspace Durable Objects nothing addresses any more. A cleared
--      column renders Slack's default bot icon; left alone it would name a URL
--      that 404s and `agents_read` would keep reporting it. Regenerate with
--      `self_set_avatar` and `agents_regenerate_avatar` after the deploy.
--
-- Nothing here touches `workspaces` or `workspace_admins`. Both go unread the
-- moment the new code is live, the later migration drops them, and until then
-- they are the record of which channel the retired admin answered in and who
-- administered it — which is to say, who may want inviting to the one that
-- survived.

INSERT OR IGNORE INTO `workspace_configs` (`workspace_id`, `key`, `value`)
	SELECT 0, 'admin_channel_id', `admin_channel_id`
	FROM `workspaces`
	WHERE `id` = 0 AND `admin_channel_id` IS NOT NULL;
--> statement-breakpoint
DELETE FROM `workspace_configs` WHERE `workspace_id` <> 0;
--> statement-breakpoint
DELETE FROM `workspace_configs` WHERE `key` = 'admin_icon_url';
--> statement-breakpoint
UPDATE `agents` SET `icon_url` = NULL WHERE `icon_url` IS NOT NULL;
