#!/usr/bin/env node
/**
 * Generates buildInfo.ts with current build timestamp
 * Run this before each build to embed the build time
 */

const fs = require('fs');
const path = require('path');

// Read version from package.json
const packageJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')
);

const buildDate = new Date().toISOString();
const buildTimestamp = Date.now();

const content = `// This file is auto-generated during build. Do not edit manually.
// Generated at: ${buildDate}

export const BUILD_INFO = {
  version: '${packageJson.version}',
  buildDate: '${buildDate}',
  buildTimestamp: ${buildTimestamp},
};
`;

const outputPath = path.join(__dirname, '../src/buildInfo.ts');
fs.writeFileSync(outputPath, content);
console.log(`Build info generated: v${packageJson.version} @ ${buildDate}`);
