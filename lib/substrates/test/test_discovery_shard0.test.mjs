process.env.AEGIS_SUITE_SHARDED = '1';
process.env.AEGIS_MONOLITH_SHARD = '0/4';
await import('./test_discovery_and_cli.test.mjs');
