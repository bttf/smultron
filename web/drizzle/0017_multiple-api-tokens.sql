-- SPEC §3, §7: a user may hold several API tokens, one per browser/machine.
--
-- The primary key moves from `user_id` to a surrogate `id`. Existing rows keep
-- their hash, paired_at and created_at, so an already-paired extension stays
-- paired. The PK name is Postgres's default for the inline PRIMARY KEY in 0000
-- (drizzle-kit cannot infer it, hence the hand-completed DROP). `user_id`
-- keeps its NOT NULL and its FK to auth.users (0001).
ALTER TABLE "smultron"."api_tokens" DROP CONSTRAINT "api_tokens_pkey";--> statement-breakpoint
ALTER TABLE "smultron"."api_tokens" ALTER COLUMN "user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "smultron"."api_tokens" ADD COLUMN "id" bigint PRIMARY KEY NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "smultron"."api_tokens_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "smultron"."api_tokens" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "smultron"."api_tokens" ADD CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash");
