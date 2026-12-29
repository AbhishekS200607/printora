-- Printora Dynamic UPI Checkout Configuration

INSERT INTO system_settings (key, value, description)
VALUES (
    'upi_checkout_config',
    '{"recipientName": "Printora Test Campus", "upiId": "printora.test@okaxis", "environment": "test", "bankApprovedMerchant": false, "merchantCode": "TEST-CAMPUS-01"}'::jsonb,
    'Dynamic UPI checkout configuration (test and live environments strictly separated)'
)
ON CONFLICT (key) DO NOTHING;
