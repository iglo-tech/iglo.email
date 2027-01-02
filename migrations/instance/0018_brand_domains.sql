-- The seed list of v2.13.0 lacked domains PayPal and Microsoft really write from. An entry still as
-- seeded gets them; one the operator changed, and the rest of the list, stay.
UPDATE settings SET value = (
  SELECT json_group_array(json(CASE brand.value
    WHEN '{"name":"PayPal","domains":["paypal.com"]}'
      THEN '{"name":"PayPal","domains":["paypal.com","paypal.co.uk","paypal.de","paypal.es","paypal.fr","paypal.it"]}'
    WHEN '{"name":"Microsoft","domains":["microsoft.com","microsoftonline.com"]}'
      THEN '{"name":"Microsoft","domains":["microsoft.com","microsoftonline.com","mail.microsoft","cloud.microsoft"]}'
    ELSE brand.value END) ORDER BY brand.key)
  FROM json_each(settings.value) brand
)
WHERE key = 'inbox.filter.brands' AND EXISTS (
  SELECT 1 FROM json_each(settings.value) brand WHERE brand.value IN (
    '{"name":"PayPal","domains":["paypal.com"]}',
    '{"name":"Microsoft","domains":["microsoft.com","microsoftonline.com"]}')
);
