-- The maintainer can choose which screenshot is the cover (shown on cards and first on the page).
-- At most one per project has is_cover = 1; with none set, the earliest upload is the cover.
ALTER TABLE screenshots ADD COLUMN is_cover INTEGER NOT NULL DEFAULT 0;
