CREATE TABLE "group_calendar_hidden" (
	"calendar_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "group_calendar_hidden_calendar_id_user_id_pk" PRIMARY KEY("calendar_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "calendars" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "group_id" uuid;--> statement-breakpoint
ALTER TABLE "mail_groups" ADD COLUMN "calendar_access" text;--> statement-breakpoint
ALTER TABLE "group_calendar_hidden" ADD CONSTRAINT "group_calendar_hidden_calendar_id_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "public"."calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_calendar_hidden" ADD CONSTRAINT "group_calendar_hidden_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_group_id_mail_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."mail_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_group_id_unique" UNIQUE("group_id");--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_one_owner" CHECK (("user_id" IS NULL) <> ("group_id" IS NULL));
