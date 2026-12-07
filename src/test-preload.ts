// Relay sandboxes (ANTHROPIC_BASE_URL=http://api-relay:8080/...) would otherwise make src/config.ts default BOARD_URL to the live relay; keep the suite hermetic.
if (process.env.BOARD_RELAY_DEFAULT === undefined) process.env.BOARD_RELAY_DEFAULT = 'off';
// Pin the accepted test token digest (sha256 of 'test-token') before any test file imports src/config.ts: src/auth.ts builds acceptedDigests once at module load, so in the shared bun test process an earlier file would otherwise freeze it without that digest.
const TEST_TOKEN_SHA256 = '4c5dc9b7708905f77f5e5d16316b5dfb425e68cb326dcd55a860e90a7707031e';
if (!process.env.CARAPA_BRAIN_AUTH_TOKEN_SHA256?.includes(TEST_TOKEN_SHA256)) {
  process.env.CARAPA_BRAIN_AUTH_TOKEN_SHA256 = [process.env.CARAPA_BRAIN_AUTH_TOKEN_SHA256, TEST_TOKEN_SHA256].filter(Boolean).join(',');
}
// Webhook token for project proj-a (sha256 of 'webhook-a-secret'); same reason as above: src/auth.ts reads config once.
const TEST_WEBHOOK_ENTRY = 'proj-a:476623e5853b09e495b9c84ad76d79b3c54e49c49cd9d7f19d961305703debef';
if (!process.env.CARAPA_BRAIN_WEBHOOK_TOKENS?.includes(TEST_WEBHOOK_ENTRY)) {
  process.env.CARAPA_BRAIN_WEBHOOK_TOKENS = [process.env.CARAPA_BRAIN_WEBHOOK_TOKENS, TEST_WEBHOOK_ENTRY].filter(Boolean).join(',');
}
// Telemetry's local sink is on by default and would append to ${GROUP_DIR}/logs/telemetry from every processor test; tests that need it build their own instance.
if (process.env.CARAPA_TELEMETRY_LOCAL === undefined) process.env.CARAPA_TELEMETRY_LOCAL = 'off';
