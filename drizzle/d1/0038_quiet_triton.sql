CREATE TABLE `ir_buyback_pdf_archive` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`disclosure_id` integer NOT NULL,
	`tdnet_id` text NOT NULL,
	`stock_id` integer NOT NULL,
	`ticker` text NOT NULL,
	`company_code` text NOT NULL,
	`company_name` text NOT NULL,
	`title` text NOT NULL,
	`pubdate` integer NOT NULL,
	`kind` text NOT NULL,
	`is_correction` integer NOT NULL,
	`document_url` text NOT NULL,
	`status` text NOT NULL,
	`source` text,
	`resolved_url` text,
	`http_status` integer,
	`r2_bucket` text,
	`r2_key` text,
	`sha256` text,
	`size_bytes` integer,
	`extraction_status` text NOT NULL,
	`max_shares` integer,
	`max_amount_yen` integer,
	`period_from` text,
	`period_to` text,
	`notion_page_id` text,
	`archived_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`disclosure_id`) REFERENCES `ir_disclosures`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`stock_id`) REFERENCES `core_stocks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ir_buyback_pdf_archive_tdnet_id_unique` ON `ir_buyback_pdf_archive` (`tdnet_id`);--> statement-breakpoint
CREATE INDEX `ir_buyback_pdf_pubdate_idx` ON `ir_buyback_pdf_archive` (`pubdate`);--> statement-breakpoint
CREATE INDEX `ir_buyback_pdf_ticker_pubdate_idx` ON `ir_buyback_pdf_archive` (`ticker`,`pubdate`);--> statement-breakpoint
CREATE INDEX `ir_buyback_pdf_kind_pubdate_idx` ON `ir_buyback_pdf_archive` (`kind`,`pubdate`);