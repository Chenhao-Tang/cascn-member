-- 把旧版自动分配生成的目标迁移为 priority='auto'（不计入优先级）；手动添加的目标不受影响
UPDATE targets
   SET priority = 'auto'
 WHERE priority = 'low'
   AND description LIKE '自动分配（目标分配器 v2.7.3）%';
