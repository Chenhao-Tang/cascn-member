-- 清理历史上未点击“已拍摄”的自动分配目标；已拍摄（status='done'）与手动目标（priority != 'auto'）保留
DELETE FROM targets
 WHERE priority = 'auto'
   AND status != 'done';
