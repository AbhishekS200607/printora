-- SmartPrint Initial Seed Data
-- Virtual Printers, Capabilities, Pricing Rules (in paise), and System Settings

INSERT INTO printers (id, station_code, name, location, driver_type, status, status_message, paper_level, toner_level, pages_per_minute, is_enabled)
VALUES
    ('11111111-1111-4111-8111-111111111101', 'LIB-01', 'Central Library Station 01', 'Ground Floor, Main Library', 'virtual', 'online', 'Ready to print', 92, 88, 18, TRUE),
    ('11111111-1111-4111-8111-111111111102', 'ENG-02', 'Engineering Block Station 02', 'CS Department Lobby', 'virtual', 'online', 'Ready to print', 76, 82, 14, TRUE),
    ('11111111-1111-4111-8111-111111111103', 'HOSTEL-03', 'Hostel Common Room 03', 'North Wing Study Hall', 'virtual', 'offline', 'Scheduled standby', 45, 60, 12, TRUE)
ON CONFLICT (station_code) DO NOTHING;

INSERT INTO printer_capabilities (printer_id, supports_color, supports_bw, supports_duplex, supported_paper_sizes, max_copies, max_pages_per_job)
VALUES
    ('11111111-1111-4111-8111-111111111101', TRUE, TRUE, TRUE, ARRAY['A4', 'A3', 'Letter'], 50, 200),
    ('11111111-1111-4111-8111-111111111102', FALSE, TRUE, TRUE, ARRAY['A4', 'Letter'], 30, 150),
    ('11111111-1111-4111-8111-111111111103', FALSE, TRUE, FALSE, ARRAY['A4'], 20, 100)
ON CONFLICT (printer_id) DO NOTHING;

INSERT INTO pricing_rules (paper_size, color_mode, duplex, price_per_page_paise, duplex_discount_paise, is_active)
VALUES
    ('A4', 'bw', FALSE, 200, 0, TRUE),      -- ₹2.00 per page
    ('A4', 'bw', TRUE, 150, 50, TRUE),      -- ₹1.50 per page (duplex)
    ('A4', 'color', FALSE, 800, 0, TRUE),   -- ₹8.00 per page
    ('A4', 'color', TRUE, 700, 100, TRUE),  -- ₹7.00 per page (duplex)
    ('A3', 'bw', FALSE, 400, 0, TRUE),      -- ₹4.00 per page
    ('A3', 'bw', TRUE, 350, 50, TRUE),      -- ₹3.50 per page
    ('A3', 'color', FALSE, 1500, 0, TRUE),  -- ₹15.00 per page
    ('A3', 'color', TRUE, 1350, 150, TRUE), -- ₹13.50 per page
    ('Letter', 'bw', FALSE, 200, 0, TRUE),
    ('Letter', 'bw', TRUE, 150, 50, TRUE),
    ('Letter', 'color', FALSE, 800, 0, TRUE),
    ('Letter', 'color', TRUE, 700, 100, TRUE)
ON CONFLICT (paper_size, color_mode, duplex) DO NOTHING;

INSERT INTO system_settings (key, value, description)
VALUES
    ('maintenance_mode', '{"enabled": false, "message": ""}'::jsonb, 'Global maintenance mode toggle'),
    ('max_pdf_size_mb', '20'::jsonb, 'Maximum allowed PDF upload size in megabytes'),
    ('temp_file_ttl_minutes', '30'::jsonb, 'Minutes before unprinted or completed PDFs are purged'),
    ('allow_real_payments', 'false'::jsonb, 'Real-money payment gateway lock (must stay false in prototype)')
ON CONFLICT (key) DO NOTHING;
