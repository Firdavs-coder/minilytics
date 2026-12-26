-- The owner's own link buttons above the overview chart ("Admin", "Website"): a JSON array of {label, url}, in order.
-- On the site row, so they come with the site and cost no extra read. NULL = none.
ALTER TABLE sites ADD COLUMN links TEXT;
