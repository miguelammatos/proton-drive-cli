#!/usr/bin/env node
/**
 * Create a standalone package with all dependencies included
 * This creates a directory that can be copied to any machine with Node.js 18+
 */

const fs = require('fs-extra');
const path = require('path');
const { execSync } = require('child_process');

// First, generate build info
require('./generate-build-info.js');

const rootDir = path.join(__dirname, '..');
const outDir = path.join(rootDir, 'standalone');
const packageJson = require(path.join(rootDir, 'package.json'));

async function createStandalone() {
  console.log('Creating standalone package...\n');

  // Clean output directory
  await fs.remove(outDir);
  await fs.ensureDir(outDir);

  // Build TypeScript first
  console.log('1. Compiling TypeScript...');
  execSync('npm run build', { cwd: rootDir, stdio: 'inherit' });

  // Copy dist
  console.log('\n2. Copying compiled files...');
  await fs.copy(path.join(rootDir, 'dist'), path.join(outDir, 'dist'));

  // Create minimal package.json for production
  console.log('3. Creating production package.json...');
  const prodPackage = {
    name: packageJson.name,
    version: packageJson.version,
    description: packageJson.description,
    main: 'dist/index.js',
    bin: {
      'proton-drive': './dist/index.js'
    },
    engines: packageJson.engines,
    dependencies: packageJson.dependencies,
  };
  await fs.writeJson(path.join(outDir, 'package.json'), prodPackage, { spaces: 2 });

  // Install production dependencies
  console.log('4. Installing production dependencies...');
  execSync('npm install --production --ignore-scripts', { cwd: outDir, stdio: 'inherit' });

  // Create wrapper script for easy execution
  console.log('5. Creating launcher script...');
  const launcherScript = `#!/usr/bin/env node
require('./dist/index.js');
`;
  await fs.writeFile(path.join(outDir, 'proton-drive'), launcherScript);
  await fs.chmod(path.join(outDir, 'proton-drive'), '755');

  // Also make the main entry executable
  await fs.chmod(path.join(outDir, 'dist', 'index.js'), '755');

  // Create a simple run script for bash
  const bashScript = `#!/bin/bash
DIR="$( cd "$( dirname "\${BASH_SOURCE[0]}" )" && pwd )"
node "\$DIR/dist/index.js" "$@"
`;
  await fs.writeFile(path.join(outDir, 'proton-drive.sh'), bashScript);
  await fs.chmod(path.join(outDir, 'proton-drive.sh'), '755');

  // Calculate size
  const { execSync: exec } = require('child_process');
  const size = exec(`du -sh ${outDir}`).toString().split('\t')[0];

  console.log(`\n✓ Standalone package created: ${outDir}`);
  console.log(`  Size: ${size}`);

  // Create tarball
  console.log('\n6. Creating tarball...');
  const tarballName = `proton-drive-cli-${packageJson.version}-standalone.tar.gz`;
  execSync(`tar -czf ${tarballName} -C ${path.dirname(outDir)} ${path.basename(outDir)}`, { cwd: rootDir });

  const tarballPath = path.join(rootDir, tarballName);
  const tarballStats = fs.statSync(tarballPath);
  const tarballSize = (tarballStats.size / 1024 / 1024).toFixed(2);

  console.log(`\n✓ Tarball created: ${tarballName}`);
  console.log(`  Size: ${tarballSize} MB`);

  console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

USAGE ON TARGET MACHINE (requires Node.js 18+):

  # Option 1: Copy the tarball and extract
  scp ${tarballName} user@target:/tmp/
  ssh user@target
  cd /tmp && tar -xzf ${tarballName}
  cd standalone
  ./proton-drive.sh login
  ./proton-drive.sh ls /
  ./proton-drive.sh upload file.txt /

  # Option 2: Run with node directly
  node dist/index.js login

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);
}

createStandalone().catch(err => {
  console.error('Failed to create standalone package:', err);
  process.exit(1);
});
