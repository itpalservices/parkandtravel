-- New booking status between Created and Parked: the car is at the facility, not yet given a place.
INSERT INTO "booking_statuses" ("id", "value")
VALUES ('bookingStatus_checkedIn', 'Checked-In')
ON CONFLICT ("id") DO NOTHING;
