import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Indexes for the paths that run constantly or under load (no table changes):
 *  - the unpaid-booking sweeper and the B2B order sweeper (every minute);
 *  - the push outbox (every few seconds);
 *  - the notifications inbox and unread badge (every app open);
 *  - event listings by status and date;
 *  - "which forms apply to this event" (every checkout);
 *  - replacing a person's seat hold.
 * Also drops a b-tree index on bookings.attribution (a JSON column nothing
 * searches; it only slowed every booking insert). It was created by mistake
 * in place of the bookings.expiresAt index, which this brings back in a
 * smaller form (pending bookings only: the rows the sweeper looks for).
 *
 * The entities list these with `synchronize: false`, so `migration:generate`
 * leaves them alone.
 */
export class HotPathIndexes1795000000000 implements MigrationInterface {
    name = 'HotPathIndexes1795000000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_2142a14ef4bd5876a698dfce26"`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_bookings_pending_expiry" ON "bookings" ("expiresAt") WHERE status = 'pending'`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_b2b_orders_awaiting_expiry" ON "b2b_orders" ("expiresAt") WHERE status = 'awaiting_payment'`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_notifications_unpushed" ON "notifications" ("createdAt") WHERE "pushedAt" IS NULL`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_notifications_user_recent" ON "notifications" ("userId", "createdAt" DESC)`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_events_status_start" ON "events" ("status", "startDate")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_registration_forms_event_ids" ON "registration_forms" USING GIN ("eventIds" jsonb_path_ops)`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_seat_reservations_user_hold" ON "seat_reservations" ("userId") WHERE "holdToken" IS NOT NULL`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_seat_reservations_user_hold"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_registration_forms_event_ids"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_events_status_start"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_notifications_user_recent"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_notifications_unpushed"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_b2b_orders_awaiting_expiry"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_bookings_pending_expiry"`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_2142a14ef4bd5876a698dfce26" ON "bookings" ("attribution") `);
    }

}
