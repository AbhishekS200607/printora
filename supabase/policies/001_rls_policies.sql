-- Row Level Security (RLS) Policies
-- Principle of least privilege: no unrestricted table access.
-- Guest-scoped queries are mediated exclusively through the authenticated backend using service_role.

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE printers ENABLE ROW LEVEL SECURITY;
ALTER TABLE printer_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_buckets ENABLE ROW LEVEL SECURITY;

-- Helper function to check admin role
CREATE OR REPLACE FUNCTION is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
    SELECT EXISTS (
        SELECT 1 FROM profiles
        WHERE id = auth.uid() AND role = 'admin' AND is_active = TRUE
    );
$$;

-- Profiles: users read/update own profile; admins read all
CREATE POLICY "Users view own profile" ON profiles
    FOR SELECT USING (auth.uid() = id OR is_admin());
CREATE POLICY "Users update own profile" ON profiles
    FOR UPDATE USING (auth.uid() = id)
    WITH CHECK (auth.uid() = id AND role = (SELECT role FROM profiles WHERE id = auth.uid()));

-- Printers & Capabilities: public read of enabled printers (no agent_token_hash exposed via views/API), admin write
CREATE POLICY "Public read enabled printers" ON printers
    FOR SELECT USING (is_enabled = TRUE OR is_admin());
CREATE POLICY "Admin manage printers" ON printers
    FOR ALL USING (is_admin());

CREATE POLICY "Public read printer capabilities" ON printer_capabilities
    FOR SELECT USING (TRUE);
CREATE POLICY "Admin manage capabilities" ON printer_capabilities
    FOR ALL USING (is_admin());

-- Pricing Rules: public read active rules, admin write
CREATE POLICY "Public read active pricing" ON pricing_rules
    FOR SELECT USING (is_active = TRUE OR is_admin());
CREATE POLICY "Admin manage pricing" ON pricing_rules
    FOR ALL USING (is_admin());

-- Print Jobs: users read/create own jobs; admins read/manage all; guests use backend service role
CREATE POLICY "Users view own print jobs" ON print_jobs
    FOR SELECT USING (auth.uid() = user_id OR is_admin());
CREATE POLICY "Users create own print jobs" ON print_jobs
    FOR INSERT WITH CHECK (auth.uid() = user_id);

-- Print Job Events: users view events for own jobs
CREATE POLICY "Users view own job events" ON print_job_events
    FOR SELECT USING (
        EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.id = job_id AND (pj.user_id = auth.uid() OR is_admin()))
    );

-- Print Files: users view own file metadata
CREATE POLICY "Users view own print files" ON print_files
    FOR SELECT USING (auth.uid() = user_id OR is_admin());

-- Payments: users view own job payments
CREATE POLICY "Users view own payments" ON payments
    FOR SELECT USING (
        EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.id = job_id AND (pj.user_id = auth.uid() OR is_admin()))
    );

-- Notifications: users read/update own notifications
CREATE POLICY "Users view own notifications" ON notifications
    FOR SELECT USING (auth.uid() = user_id OR is_admin());
CREATE POLICY "Users mark own notifications read" ON notifications
    FOR UPDATE USING (auth.uid() = user_id);

-- Receipts: users view own receipts
CREATE POLICY "Users view own receipts" ON receipts
    FOR SELECT USING (
        EXISTS (SELECT 1 FROM print_jobs pj WHERE pj.id = job_id AND (pj.user_id = auth.uid() OR is_admin()))
    );

-- Admin-only tables (no direct client access for non-admins)
CREATE POLICY "Admin read audit logs" ON audit_logs FOR SELECT USING (is_admin());
CREATE POLICY "Admin manage system settings" ON system_settings FOR ALL USING (is_admin());
CREATE POLICY "Admin view payment events" ON payment_events FOR SELECT USING (is_admin());
