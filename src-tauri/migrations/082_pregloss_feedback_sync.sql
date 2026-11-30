-- 预注反馈跨设备同步。
-- 反馈按（词元、义项）做 LWW，和其他同步表一样带 updated_by_device。
-- difficulty 随反馈一起记下：θ 不再单独存，而是从全部反馈按时间重放得出，
-- 这样两台设备收到同一批反馈就算出同一个 θ，不需要再同步一个会互相覆盖的数。
-- 本迁移之前的行没有 difficulty，只当单词覆盖用，不参与 θ。
ALTER TABLE pregloss_feedback ADD COLUMN difficulty REAL;
ALTER TABLE pregloss_feedback ADD COLUMN updated_by_device TEXT NOT NULL DEFAULT 'migration';
DROP TABLE IF EXISTS pregloss_estimate;
