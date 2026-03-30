#!/usr/bin/env node
/**
 * Bundle the CLI into a single standalone file using esbuild
 */

const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

// First, generate build info
require('./generate-build-info.js');

const outfile = path.join(__dirname, '../dist/proton-drive-cli.bundle.js');

async function bundle() {
  try {
    const result = await esbuild.build({
      entryPoints: [path.join(__dirname, '../src/index.ts')],
      bundle: true,
      platform: 'node',
      target: 'node18',
      outfile,
      format: 'cjs',
      minify: false, // Keep readable for debugging
      sourcemap: false,
      // Node.js built-in modules - these are available on the target system
      // We don't bundle them since they're part of Node.js itself
      // Also mark openpgp as external due to dynamic require issues
      external: [
        // Node built-ins
        'fs',
        'fs/promises',
        'path',
        'os',
        'crypto',
        'http',
        'https',
        'net',
        'tls',
        'url',
        'util',
        'stream',
        'stream/promises',
        'zlib',
        'events',
        'buffer',
        'readline',
        'readline/promises',
        'child_process',
        'assert',
        'querystring',
        'string_decoder',
        'tty',
        'worker_threads',
        // Packages with dynamic require issues - will be bundled separately
        'openpgp',
        '@protontech/openpgp',
      ],
      define: {
        'process.env.NODE_ENV': '"production"'
      },
      logLevel: 'info',
    });

    // Add shebang at the beginning of the file (remove any existing one first)
    let content = fs.readFileSync(outfile, 'utf8');
    // Remove existing shebang if present
    content = content.replace(/^#!.*\n/, '');
    fs.writeFileSync(outfile, '#!/usr/bin/env node\n' + content);

    // Make it executable
    fs.chmodSync(outfile, '755');

    const stats = fs.statSync(outfile);
    const sizeMB = (stats.size / 1024 / 1024).toFixed(2);

    console.log(`\n✓ Bundle created: ${outfile}`);
    console.log(`  Size: ${sizeMB} MB`);
    console.log(`\nUsage on target machine (Node.js 18+ required):`);
    console.log(`  ./proton-drive-cli.bundle.js login`);
    console.log(`  ./proton-drive-cli.bundle.js ls /`);
    console.log(`  ./proton-drive-cli.bundle.js upload file.txt /`);

  } catch (error) {
    console.error('Bundle failed:', error);
    process.exit(1);
  }
}

bundle();
