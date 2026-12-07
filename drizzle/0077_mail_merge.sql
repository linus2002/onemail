CREATE TABLE "mail_merge_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merge_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"email" "citext" NOT NULL,
	"fields" jsonb NOT NULL,
	"message_id" uuid,
	"error" text,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "mail_merges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"from_address" "citext" NOT NULL,
	"subject" text NOT NULL,
	"html" text NOT NULL,
	"attachment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "mail_merge_recipients" ADD CONSTRAINT "mail_merge_recipients_merge_id_mail_merges_id_fk" FOREIGN KEY ("merge_id") REFERENCES "public"."mail_merges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_merge_recipients" ADD CONSTRAINT "mail_merge_recipients_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_merges" ADD CONSTRAINT "mail_merges_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_merges" ADD CONSTRAINT "mail_merges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_merge_recipients_merge_idx" ON "mail_merge_recipients" USING btree ("merge_id","position");--> statement-breakpoint
CREATE INDEX "mail_merges_mailbox_idx" ON "mail_merges" USING btree ("mailbox_id","created_at");