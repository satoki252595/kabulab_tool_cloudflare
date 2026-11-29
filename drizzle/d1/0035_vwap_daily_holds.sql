CREATE TABLE `vwap_daily_holds` (
	`code` text PRIMARY KEY NOT NULL,
	`reason_code` text NOT NULL,
	`source_latest_bar` text,
	`first_seen_run` text NOT NULL,
	`last_seen_run` text NOT NULL,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`attempts` integer NOT NULL,
	`resolved_at` text
);
