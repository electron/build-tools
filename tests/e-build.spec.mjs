import fs from 'node:fs';
import path from 'node:path';
import createSandbox from './sandbox';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('e-build', () => {
  let sandbox;
  let root;

  beforeEach(() => {
    sandbox = createSandbox({ stubDepotTools: true });
    root = path.join(sandbox.tmpdir, sandbox.randomString());

    const result = sandbox
      .eRunner()
      .args('init', '--root', root, '--remote-build', 'none', sandbox.randomString())
      .run();
    expect(result.exitCode).toStrictEqual(0);

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  describe('--gen=only', () => {
    it('fails if `gn gen` fails', () => {
      // the stub gn fails because src/ has no `.gn` dotfile
      const result = sandbox.eRunner().args('build', '--gen=only').run();

      expect(result.exitCode).toStrictEqual(1);
      expect(result.stderr).toMatch(/ERR/);
      expect(result.stderr).toMatch(/gn gen failed/);
    });

    it('succeeds if `gn gen` succeeds', () => {
      fs.writeFileSync(path.join(root, 'src', '.gn'), '');

      const result = sandbox.eRunner().args('build', '--gen=only').run();

      expect(result.exitCode).toStrictEqual(0);
    });
  });
});
