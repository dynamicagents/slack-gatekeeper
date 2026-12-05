-- Drop what Workspaces left behind: the `workspaces` and `workspace_admins`
-- tables, the `workspace_id` columns on `agents`, `agent_channels` and
-- `workspace_configs`, and `hitl_requests`, which `hitl_forms` superseded in
-- 0022. 0024 made all of them unread, and this is the later release it named.
--
-- This one does NOT tolerate the Worker it deploys over, and that is accepted,
-- not overlooked. The release before it stopped reading these tables but still
-- names the columns: every config read filters on `workspace_configs.workspace_id
-- = 0`, and every read or write of `agents` names `workspace_id`. Between this
-- migration and the new Worker going live, and for as long after it as a Durable
-- Object keeps its old code, those statements fail.
--
-- That costs any Slack message posted in the gap, and it is lost, not retried.
-- The webhook acknowledges a message before it looks up which agents it wakes,
-- so the lookup fails after Slack has its 200 and before any Workflow exists to
-- retry it. Nobody is told: the message just gets no reply. The gap is the
-- `wrangler deploy` step, 11 to 12 seconds in the deploys before this one.
-- Making the old statements tolerate this schema would take a third, code-only
-- release, and for one Slack workspace a dozen seconds is cheaper than that.
-- Merge it when nobody is posting, with no task pending.
--
-- Nothing here can be dropped on its own. `workspaces` is the FK parent of
-- `agents`, `agent_channels`, `workspace_configs` and `workspace_admins`, so the
-- three that survive are rebuilt without the column first, and `workspaces` goes
-- last, when nothing references it. `agents` is in turn the FK parent of
-- `agent_channels`, `agent_tasks`, `hitl_forms` and `hitl_requests`, so its
-- children move out of the way before its rebuild, for the reason 0019 and 0021
-- give: in D1 `PRAGMA foreign_keys=OFF` does nothing inside the implicit
-- transaction, and `defer_foreign_keys` only moves the failure to the commit.
-- drizzle-kit's own output for this schema change does neither, and dies.
--
-- The whole file is one transaction, so a failure anywhere, the guard included,
-- rolls back to the state 0024 left.

-- The guard. The config rebuild below keeps only scope 0, and dropping
-- `workspace_admins` discards whoever it lists. 0024 deleted every config row
-- outside scope 0, and no production write path ever made a `bootstrap` admin,
-- so both counts should be zero. If either is not, this insert fails its CHECK,
-- whose name says which, and nothing is lost.
CREATE TABLE `__guard_0025` (
	`configs_outside_scope_0` integer NOT NULL,
	`bootstrap_admins` integer NOT NULL,
	CONSTRAINT "workspace_configs_hold_only_scope_0" CHECK(`configs_outside_scope_0` = 0),
	CONSTRAINT "workspace_admins_hold_no_bootstrap_admin" CHECK(`bootstrap_admins` = 0)
);
--> statement-breakpoint
INSERT INTO `__guard_0025` SELECT
	(SELECT count(*) FROM `workspace_configs` WHERE `workspace_id` <> 0),
	(SELECT count(*) FROM `workspace_admins` WHERE `source` = 'bootstrap');--> statement-breakpoint
DROP TABLE `__guard_0025`;--> statement-breakpoint

-- A child of `agents` that nothing references. Its three indexes go with it.
DROP TABLE `hitl_requests`;--> statement-breakpoint

-- `workspace_configs`, keyed by `key` alone. Nothing references it.
CREATE TABLE `__new_workspace_configs` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_workspace_configs`("key", "value", "created_at", "updated_at") SELECT "key", "value", "created_at", "updated_at" FROM `workspace_configs` WHERE "workspace_id" = 0;--> statement-breakpoint
DROP TABLE `workspace_configs`;--> statement-breakpoint
ALTER TABLE `__new_workspace_configs` RENAME TO `workspace_configs`;--> statement-breakpoint

-- Move the rest of `agents`' children aside. `agent_tasks` and `hitl_forms` come
-- back unchanged. `agent_channels` loses a column, so it is dropped and created
-- again below rather than emptied.
CREATE TABLE `__bkp_agent_channels` AS SELECT `channel_id`, `agent_name`, `created_at` FROM `agent_channels`;--> statement-breakpoint
CREATE TABLE `__bkp_agent_tasks` AS SELECT * FROM `agent_tasks`;--> statement-breakpoint
CREATE TABLE `__bkp_hitl_forms` AS SELECT * FROM `hitl_forms`;--> statement-breakpoint
DROP TABLE `agent_channels`;--> statement-breakpoint
DELETE FROM `agent_tasks`;--> statement-breakpoint
DELETE FROM `hitl_forms`;--> statement-breakpoint

-- `agents`, without `workspace_id`, its FK or its index. Both CHECKs name their
-- column unqualified, as 0011, 0019 and 0021 wrote them.
CREATE TABLE `__new_agents` (
	`name` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`display_name` text,
	`icon_url` text,
	`a2a_endpoint` text NOT NULL,
	`tenant_id` text NOT NULL,
	`card_signing_jku` text,
	`card_signing_kid` text,
	`enabled` integer DEFAULT true NOT NULL,
	`notify_on` text NOT NULL,
	`task_deadline_seconds` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT "agents_name_lowercase" CHECK("name" = lower("name")),
	CONSTRAINT "agents_tenant_id_nonempty" CHECK("tenant_id" <> '')
);
--> statement-breakpoint
INSERT INTO `__new_agents`("name", "kind", "display_name", "icon_url", "a2a_endpoint", "tenant_id", "card_signing_jku", "card_signing_kid", "enabled", "notify_on", "task_deadline_seconds", "created_at", "updated_at") SELECT "name", "kind", "display_name", "icon_url", "a2a_endpoint", "tenant_id", "card_signing_jku", "card_signing_kid", "enabled", "notify_on", "task_deadline_seconds", "created_at", "updated_at" FROM `agents`;--> statement-breakpoint
DROP TABLE `agents`;--> statement-breakpoint
ALTER TABLE `__new_agents` RENAME TO `agents`;--> statement-breakpoint

-- `agent_channels` again, created only now so that its FK names the rebuilt
-- `agents` and never had a row pointing at the one just dropped.
CREATE TABLE `agent_channels` (
	`channel_id` text NOT NULL,
	`agent_name` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`channel_id`, `agent_name`),
	FOREIGN KEY (`agent_name`) REFERENCES `agents`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_agent_channels_agent` ON `agent_channels` (`agent_name`);--> statement-breakpoint

-- Restore the children. Every agent name survived the rebuild unchanged, so
-- each row finds the parent it had before.
INSERT INTO `agent_channels`("channel_id", "agent_name", "created_at") SELECT "channel_id", "agent_name", "created_at" FROM `__bkp_agent_channels`;--> statement-breakpoint
INSERT INTO `agent_tasks` SELECT * FROM `__bkp_agent_tasks`;--> statement-breakpoint
INSERT INTO `hitl_forms` SELECT * FROM `__bkp_hitl_forms`;--> statement-breakpoint
DROP TABLE `__bkp_agent_channels`;--> statement-breakpoint
DROP TABLE `__bkp_agent_tasks`;--> statement-breakpoint
DROP TABLE `__bkp_hitl_forms`;--> statement-breakpoint

-- Last, now that nothing holds a foreign key to either. The unique index on
-- `workspaces.admin_channel_id` and `idx_ws_admins_user` go with their tables.
DROP TABLE `workspace_admins`;--> statement-breakpoint
DROP TABLE `workspaces`;
