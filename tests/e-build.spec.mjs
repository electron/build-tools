import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import createSandbox from './sandbox';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// A full `e build` checks for the Metal toolchain on macOS before it gets as
// far as `gn gen`, so those tests can only run where it is installed
const canRunFullBuild =
  process.platform !== 'darwin' ||
  spawnSync('xcrun', ['metal', '--version'], { stdio: 'ignore' }).status === 0;

describe('e-build', () => {
  let sandbox;
  let src;
  let outDir;
  let buildStamp;

  beforeEach(() => {
    sandbox = createSandbox({ stubDepotTools: true });
    const root = path.join(sandbox.tmpdir, sandbox.randomString());
    src = path.join(root, 'src');
    outDir = path.join(src, 'out', 'Testing');
    buildStamp = path.join(outDir, '.e-build-succeeded');

    const result = sandbox
      .eRunner()
      .args('init', '--root', root, '--remote-build', 'none', sandbox.randomString())
      .run();
    expect(result.exitCode).toStrictEqual(0);

    fs.mkdirSync(src, { recursive: true });
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  // the stub gn fails unless src/ has a `.gn` dotfile
  const makeGNGenSucceed = () => fs.writeFileSync(path.join(src, '.gn'), '');
  const makeGNGenFail = () => fs.rmSync(path.join(src, '.gn'), { force: true });

  // the stub autoninja fails if src/ has an `.autoninja-fail` file
  const makeNinjaSucceed = () => fs.rmSync(path.join(src, '.autoninja-fail'), { force: true });
  const makeNinjaFail = () => fs.writeFileSync(path.join(src, '.autoninja-fail'), '');

  const eBuild = (...args) => {
    // Under vitest `ensureSDK()` returns an empty path, so on macOS a run leaves
    // a dangling SDK symlink behind that the next run in the same out dir
    // trips over
    fs.rmSync(path.join(outDir, 'xcode_links'), { recursive: true, force: true });

    return sandbox
      .eRunner()
      .args('build', ...args)
      .run();
  };

  describe('--gen=only', () => {
    it('fails if `gn gen` fails', () => {
      const result = eBuild('--gen=only');

      expect(result.exitCode).toStrictEqual(1);
      expect(result.stderr).toMatch(/ERR/);
      expect(result.stderr).toMatch(/gn gen failed/);
      expect(fs.existsSync(buildStamp)).toStrictEqual(false);
    });

    it('succeeds if `gn gen` succeeds', () => {
      makeGNGenSucceed();

      const result = eBuild('--gen=only');

      expect(result.exitCode).toStrictEqual(0);
      expect(fs.existsSync(buildStamp)).toStrictEqual(true);
    });
  });

  describe.skipIf(!canRunFullBuild)('`gn gen`', () => {
    it('is skipped after a successful build', () => {
      makeGNGenSucceed();
      expect(eBuild().exitCode).toStrictEqual(0);
      expect(fs.existsSync(buildStamp)).toStrictEqual(true);

      // this build would fail if it ran `gn gen` again
      makeGNGenFail();
      expect(eBuild().exitCode).toStrictEqual(0);
    });

    it('runs again after a failed `gn gen`', () => {
      const failed = eBuild();
      expect(failed.exitCode).toStrictEqual(1);
      expect(failed.stderr).toMatch(/gn gen failed/);
      expect(fs.existsSync(buildStamp)).toStrictEqual(false);
      expect(fs.existsSync(path.join(outDir, 'build.ninja'))).toStrictEqual(true);

      const result = eBuild();
      expect(result.exitCode).toStrictEqual(1);
      expect(result.stderr).toMatch(/gn gen failed/);
    });

    it('runs again after a failed build', () => {
      makeGNGenSucceed();
      expect(eBuild().exitCode).toStrictEqual(0);

      makeNinjaFail();
      expect(eBuild().exitCode).toStrictEqual(1);
      expect(fs.existsSync(buildStamp)).toStrictEqual(false);

      // `gn gen` now fails, which shows that this build ran it
      makeNinjaSucceed();
      makeGNGenFail();
      const result = eBuild();
      expect(result.exitCode).toStrictEqual(1);
      expect(result.stderr).toMatch(/gn gen failed/);
    });

    it('is still skipped by --gen=off after a failed build', () => {
      makeGNGenSucceed();
      expect(eBuild().exitCode).toStrictEqual(0);
      makeNinjaFail();
      expect(eBuild().exitCode).toStrictEqual(1);

      makeNinjaSucceed();
      makeGNGenFail();
      expect(eBuild('--gen=off').exitCode).toStrictEqual(0);

      // that build did not run `gn gen`, so the next one still has to
      expect(fs.existsSync(buildStamp)).toStrictEqual(false);
      const result = eBuild();
      expect(result.exitCode).toStrictEqual(1);
      expect(result.stderr).toMatch(/gn gen failed/);
    });

    it('stays skipped after a successful --gen=off build', () => {
      makeGNGenSucceed();
      expect(eBuild().exitCode).toStrictEqual(0);

      makeGNGenFail();
      expect(eBuild('--gen=off').exitCode).toStrictEqual(0);
      expect(fs.existsSync(buildStamp)).toStrictEqual(true);

      // this build would fail if it ran `gn gen` again
      expect(eBuild().exitCode).toStrictEqual(0);
    });
  });
});
