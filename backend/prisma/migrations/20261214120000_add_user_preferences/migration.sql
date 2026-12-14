-- Per-user UI preferences (e.g. the bookings table column layout): one JSON value per user and key.
-- user_id is the Auth0 user id (sub).

-- CreateTable
CREATE TABLE "user_preferences" (
    "user_id" VARCHAR(255) NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_preferences_pkey" PRIMARY KEY ("user_id","key")
);
