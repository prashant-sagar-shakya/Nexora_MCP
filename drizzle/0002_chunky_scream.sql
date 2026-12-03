ALTER TABLE "tasks" ADD COLUMN "progress" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "progress_stage" text DEFAULT 'Ready' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_type" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_content" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_summary" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "error_message" text;