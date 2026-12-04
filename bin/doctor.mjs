#!/usr/bin/env node
/**
 * dsh-memory-atlas · 自检 CLI
 *
 *   npx dsh-memory-doctor
 *   DSH_MEMORY_DIR=/path/to/memory npx dsh-memory-doctor
 *   node bin/doctor.mjs --json
 */
import { resolveOptions } from '../lib/config.js';
import { formatReport, runDoctor } from '../lib/doctor.js';

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const memoryDirArg = argv.find((a) => a.startsWith('--memory-dir='));
const chainOff = argv.includes('--no-chain');

const config = {};
if (memoryDirArg) config.memoryDir = memoryDirArg.slice('--memory-dir='.length);
if (chainOff) config.chainFile = false;

const result = runDoctor(resolveOptions(config));

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(formatReport(result));
}
process.exit(result.ok ? 0 : 1);
