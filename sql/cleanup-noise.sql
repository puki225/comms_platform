-- One-off cleanup: remove conversations that are NOT Shopify contact-form emails or replies to them.
-- Step 1: look first. How many would be deleted vs kept?
SELECT (subject ILIKE '%New customer message%') AS keep, status, count(*)
FROM comms_conversations GROUP BY 1, 2 ORDER BY 1, 2;

-- Step 2: delete the noise (messages go with them via ON DELETE CASCADE). Run only after step 1 looks right.
DELETE FROM comms_conversations WHERE subject NOT ILIKE '%New customer message%';
