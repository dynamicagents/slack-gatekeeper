-- Unhook the workspace scope: take the schema off the three `workspace_id`
-- columns without dropping anything, so that the release *after* this one can
-- drop them under a live Worker.
--
-- Nothing here drops a table or a column, and that is the whole point. Migrations
-- are applied *before* the new version is published, so every statement in a file
-- has to read correctly to the code on both sides of it — and the code on the old
-- side (#152's) still selects `agents.workspace_id` in every whole-row read,
-- still writes it on registration and attachment, and still upserts config on
-- `(workspace_id, key)`. Dropping any of that here would break the Worker that is
-- still serving, and the worst of it would be silent: `resolveTargets` runs inside
-- `ctx.waitUntil`, after Slack has been acked, so a message delivered in the gap
-- would vanish with no 🛑 and no notice.
--
-- So this migration leaves both shapes satisfied at once, and what it removes is
-- only what would *refuse* the drop in 0026: SQLite cannot `DROP COLUMN` a column
-- that is indexed, named in a foreign key clause, or part of the primary key, and
-- `workspace_id` is all three of those across the three tables.
--
-- What this does, in the order it matters:
--
--   1. Empties `hitl_requests` — the only data this file does not carry forward,
--      and the only irreversible thing it does. Those rows are the
--      human-in-the-loop prompts from before a prompt held a form: superseded by
--      `hitl_forms` in 0022, and read by nothing since.
--
--      *Dump them before merging the release that carries this file*, because the
--      merge is what applies it and nothing here can check that you did:
--
--          npx wrangler d1 execute da-registry --remote --json \
--            --command "SELECT * FROM hitl_requests" > hitl_requests.json
--
--      Emptied here rather than left for 0026 to drop along with the table,
--      because the release that publishes alongside this one stops clearing it in
--      `unregisterAgent`: the table still holds a foreign key to `agents.name`, so
--      a surviving row would refuse an agent deletion until 0026 landed. The table
--      itself goes in 0026, for the same reason the columns do.
--
--   2. Rebuilds `agents` with `workspace_id` as a plain nullable `integer`: no
--      `NOT NULL`, no foreign key to `workspaces`, and `idx_agents_workspace_id`
--      deliberately not recreated. The values are carried through unchanged. The
--      old code keeps writing 0 into it and keeps reading it back; the new code
--      never names it, so rows it writes leave it null, which nothing reads.
--
--   3. Rebuilds `agent_channels` the same way — it only ever held the column to
--      say the same thing, and only its foreign key to `workspaces` goes. Its
--      primary key, its `idx_agent_channels_agent` index and its foreign key to
--      `agents.name` all survive.
--
--   4. Rebuilds `workspace_configs` keeping the `(workspace_id, key)` primary key,
--      because the old code's upsert names exactly that conflict target, and gives
--      the column `DEFAULT 0` so the new code's insert may omit it. The unique
--      index on `key` alone is what the new code's `ON CONFLICT (key)` aims at.
--      0024 left exactly one scope in this table, so that index cannot collide; if
--      it somehow does, this migration fails and that is the correct outcome.
--
-- A rebuild rather than `ALTER TABLE`: SQLite has no `ALTER COLUMN`, so relaxing a
-- `NOT NULL`, removing a foreign key clause and changing a primary key are all
-- table rebuilds. 0026 then needs no rebuild for two of the three — a plain
-- nullable, unindexed, unreferenced column is one SQLite *can* drop in place, as
-- 0005 already did on this database.
--
-- The children of `agents` move out of the way first, exactly as 0019 and 0021
-- did. The `PRAGMA foreign_keys=OFF` drizzle-kit emits around a rebuild does
-- nothing: D1 runs a migration inside an implicit transaction and SQLite ignores
-- `foreign_keys` inside one, so `DROP TABLE agents` would perform an implicit
-- DELETE that orphans every child row — `agent_channels`, `agent_tasks` and
-- `hitl_forms` all hold a foreign key to `agents.name` — and the migration would
-- die with FOREIGN KEY constraint failed. `PRAGMA defer_foreign_keys` is not
-- enough on its own either; 0019's header has the detail. `hitl_requests` is the
-- fourth child and needs no backup, having been emptied in step 1.
--
-- Both CHECKs are restated naming their columns unqualified, as 0011, 0019 and
-- 0021 wrote them. Qualified, they would say `__new_agents` and the surviving
-- constraint would depend on ALTER TABLE RENAME rewriting the reference.
--
-- The whole file is one transaction, so the children are never observably empty
-- and a failure at any point rolls back to the pre-0025 state — `hitl_requests`
-- included, so a deploy that trips the guard in step 4 has not spent those rows.
DELETE FROM `hitl_requests`;--> statement-breakpoint

CREATE TABLE `__bkp_agent_channels` AS SELECT * FROM `agent_channels`;--> statement-breakpoint
CREATE TABLE `__bkp_agent_tasks` AS SELECT * FROM `agent_tasks`;--> statement-breakpoint
CREATE TABLE `__bkp_hitl_forms` AS SELECT * FROM `hitl_forms`;--> statement-breakpoint
DELETE FROM `agent_channels`;--> statement-breakpoint
DELETE FROM `agent_tasks`;--> statement-breakpoint
DELETE FROM `hitl_forms`;--> statement-breakpoint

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
	`workspace_id` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT "agents_name_lowercase" CHECK("name" = lower("name")),
	CONSTRAINT "agents_tenant_id_nonempty" CHECK("tenant_id" <> '')
);
--> statement-breakpoint
INSERT INTO `__new_agents`("name", "kind", "display_name", "icon_url", "a2a_endpoint", "tenant_id", "card_signing_jku", "card_signing_kid", "enabled", "notify_on", "task_deadline_seconds", "workspace_id", "created_at", "updated_at") SELECT "name", "kind", "display_name", "icon_url", "a2a_endpoint", "tenant_id", "card_signing_jku", "card_signing_kid", "enabled", "notify_on", "task_deadline_seconds", "workspace_id", "created_at", "updated_at" FROM `agents`;--> statement-breakpoint
DROP TABLE `agents`;--> statement-breakpoint
ALTER TABLE `__new_agents` RENAME TO `agents`;--> statement-breakpoint

CREATE TABLE `__new_agent_channels` (
	`channel_id` text NOT NULL,
	`agent_name` text NOT NULL,
	`workspace_id` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`channel_id`, `agent_name`),
	FOREIGN KEY (`agent_name`) REFERENCES `agents`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
DROP TABLE `agent_channels`;--> statement-breakpoint
ALTER TABLE `__new_agent_channels` RENAME TO `agent_channels`;--> statement-breakpoint
CREATE INDEX `idx_agent_channels_agent` ON `agent_channels` (`agent_name`);--> statement-breakpoint

-- Restore the children. Every agent name survived the rebuild unchanged, so each
-- row finds the parent it had before. `agent_channels` is named column by column
-- because it was itself rebuilt above; the other two are untouched tables.
INSERT INTO `agent_channels`("channel_id", "agent_name", "workspace_id", "created_at") SELECT "channel_id", "agent_name", "workspace_id", "created_at" FROM `__bkp_agent_channels`;--> statement-breakpoint
INSERT INTO `agent_tasks` SELECT * FROM `__bkp_agent_tasks`;--> statement-breakpoint
INSERT INTO `hitl_forms` SELECT * FROM `__bkp_hitl_forms`;--> statement-breakpoint
DROP TABLE `__bkp_agent_channels`;--> statement-breakpoint
DROP TABLE `__bkp_agent_tasks`;--> statement-breakpoint
DROP TABLE `__bkp_hitl_forms`;--> statement-breakpoint

CREATE TABLE `__new_workspace_configs` (
	`workspace_id` integer DEFAULT 0 NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`workspace_id`, `key`)
);
--> statement-breakpoint
INSERT INTO `__new_workspace_configs`("workspace_id", "key", "value", "created_at", "updated_at") SELECT "workspace_id", "key", "value", "created_at", "updated_at" FROM `workspace_configs`;--> statement-breakpoint
DROP TABLE `workspace_configs`;--> statement-breakpoint
ALTER TABLE `__new_workspace_configs` RENAME TO `workspace_configs`;--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_configs_key_unique` ON `workspace_configs` (`key`);
