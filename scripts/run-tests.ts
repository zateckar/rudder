// Bare positional filters also match release checkouts nested under tmp.
// Pass explicit relative paths to Bun while retaining a single module registry.
const suites = ['src', 'scripts'].flatMap(dir =>
  [...new Bun.Glob('**/*.{test,spec}.{ts,tsx,js,jsx,mts,mjs,cts,cjs}').scanSync({ cwd: dir })]
    .map(name => './' + dir + '/' + name.replaceAll('\\', '/')).sort());
if (!suites.length) throw new Error('No test suites found');
const child = Bun.spawn([process.execPath, 'test', ...process.argv.slice(2), ...suites], {
  stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exit(await child.exited);
