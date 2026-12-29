UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:get')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:get');
UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:send')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:send');
UPDATE roles SET permissions=json_insert(permissions,'$[#]','inbox:manage')
WHERE id=1 AND type='user' AND name='Super Admin'
AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='inbox:manage');
