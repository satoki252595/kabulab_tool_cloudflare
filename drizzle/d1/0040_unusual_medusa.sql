CREATE TABLE `edinet_dps_source_absence` (
	`doc_id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`last_seen_date` text NOT NULL,
	`observed_days` integer NOT NULL,
	`resolved_at` text
);
