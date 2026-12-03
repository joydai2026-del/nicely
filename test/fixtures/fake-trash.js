#!/usr/bin/env node
'use strict';
// Test stand-in for /usr/bin/trash: moves each argument into $FAKE_TRASH_DIR
// (never the real Trash). Used by test/installer.test.js through NICELY_TRASH_CMD.
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.FAKE_TRASH_DIR;
if (!dir) {
  console.error('FAKE_TRASH_DIR is not set');
  process.exit(64);
}
for (const p of process.argv.slice(2)) {
  fs.renameSync(p, path.join(dir, `${Date.now()}-${path.basename(p)}`));
}
