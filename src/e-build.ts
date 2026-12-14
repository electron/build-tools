#!/usr/bin/env node

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { program } from 'commander';

import * as evmConfig from './evm-config.js';
import { ensureCrossClang } from './utils/cross-clang.js';
import { color, fatal } from './utils/logging.js';
import * as depot from './utils/depot-tools.js';
import { ensureDir } from './utils/paths.js';
import { ensureMetalToolchain } from './utils/prereqs.js';
import * as reclient from './utils/reclient.js';
import * as siso from './utils/siso.js';
import { updateLearnedWeights, weightsEnv } from './utils/siso-weights.js';
import { ensureSDK, ensureSDKAndSymlink } from './utils/sdk.js';
import type { SanitizedConfig } from './types.js';

function getGNArgs(config: SanitizedConfig): string {
  const configArgs = config.gen.args;

  if (process.platform === 'darwin') {
    const sdkArg = `mac_sdk_path = "${ensureSDKAndSymlink(config)}"`;
    if (!configArgs.includes(sdkArg)) {
      configArgs.push(sdkArg);
    }
  }

  // GN_EXTRA_ARGS is a list of GN args to append to the default args.
  const extra = process.env['GN_EXTRA_ARGS'];
  if (process.env['CI'] && extra) {
    const envArgs = extra.split(' ').map((s) => s.trim());
    return [...configArgs, ...envArgs].join(os.EOL);
  }

  return configArgs.join(os.EOL);
}

// Exists only while the most recent `e build` in this out dir succeeded. In any
// other state (a failed or interrupted run, or an out dir that `e build` has
// never completed in) the next `e build` starts from `gn gen`. A successful
// `--gen=off` build keeps the stamp but never creates it: it skipped `gn gen`,
// so it says nothing about a run that failed before it.
function buildStampFile(config: SanitizedConfig): string {
  return path.resolve(evmConfig.outDir(config), '.e-build-succeeded');
}

async function runGNGen(config: SanitizedConfig): Promise<void> {
  depot.ensure();
  const gnBasename = os.platform() === 'win32' ? 'gn.bat' : 'gn';
  const gnPath = path.resolve(depot.DEPOT_TOOLS_DIR, gnBasename);
  const gnArgs = getGNArgs(config);
  const argsFile = path.resolve(evmConfig.outDir(config), 'args.gn');
  ensureDir(evmConfig.outDir(config));
  fs.writeFileSync(argsFile, gnArgs, { encoding: 'utf8' });
  const execArgs = ['gen', `out/${config.gen.out}`];
  const execOpts = { cwd: path.resolve(config.root, 'src') };
  await depot.spawn(config, gnPath, execArgs, execOpts, 'gn gen failed');
}

type GenMode = 'on' | 'off' | 'only';

async function ensureGNGen(
  config: SanitizedConfig,
  genMode: GenMode,
  lastBuildSucceeded: boolean,
): Promise<void> {
  const buildfile = path.resolve(evmConfig.outDir(config), 'build.ninja');

  if (genMode === 'only') return runGNGen(config);

  if (genMode === 'off') {
    if (!fs.existsSync(buildfile))
      fatal(`Cannot skip \`gn gen\` because ${color.path(buildfile)} does not exist.`);
    console.info(`${color.info} Using pre-existing build files in ${color.path(buildfile)}`);
    return;
  }

  if (!lastBuildSucceeded) return runGNGen(config);
  const argsFile = path.resolve(evmConfig.outDir(config), 'args.gn');
  if (!fs.existsSync(argsFile)) return runGNGen(config);
  const contents = fs.readFileSync(argsFile, 'utf8');
  // If the current args do not match the args file, re-run gen
  if (contents.trim() !== getGNArgs(config)) {
    return runGNGen(config);
  }
}

async function runNinja(
  config: SanitizedConfig,
  target: string,
  ninjaArgs: string[],
  genMode: GenMode,
  lastBuildSucceeded: boolean,
): Promise<number> {
  ninjaArgs.push('-C', path.join('out', config.gen.out));

  if (reclient.usingRemote && config.remoteBuild !== 'none') {
    const hasExecute = reclient.auth(config);

    // Autoninja sets this absurdly high, we take it down a notch
    if (
      !ninjaArgs.includes('-j') &&
      !ninjaArgs.find((arg) => /^-j[0-9]+$/.test(arg.trim())) &&
      config.remoteBuild === 'reclient'
    ) {
      ninjaArgs.push('-j', '200');
    }

    if (config.remoteBuild === 'siso') {
      ninjaArgs.push(...siso.flags(config, hasExecute, ninjaArgs).map(String));
    }
  } else {
    console.info(`${color.info} Building ${target} with remote execution disabled`);
  }

  ensureMetalToolchain();

  depot.ensure();
  await ensureGNGen(config, genMode, lastBuildSucceeded);

  // Using remoteexec means that we need autoninja so that reproxy is started + stopped
  // correctly
  const ninjaName = config.reclient !== 'none' ? 'autoninja' : 'ninja';

  const exec = os.platform() === 'win32' ? `${ninjaName}.bat` : ninjaName;
  const args = [...ninjaArgs, target];
  // Both apply to every siso build, including --no-remote ones.
  const env: Record<string, string> = {
    ...siso.buildEnv(config),
    ...weightsEnv(config, ninjaArgs),
  };
  if (!reclient.usingRemote && config.reclient !== 'none') {
    env['RBE_remote_disabled'] = 'true';
  }
  const opts: Partial<depot.DepotOpts> = {
    cwd: path.resolve(config.root, 'src'),
    env,
  };
  const result = await depot.spawn(config, exec, args, opts);
  if (result.status === 0 && config.remoteBuild === 'siso') {
    updateLearnedWeights(config);
  }
  return result.status ?? 1;
}

interface BuildOptions {
  gen: GenMode;
  target?: string;
  remote: boolean;
}

program
  .arguments('[ninjaArgs...]')
  .description('Build Electron and other targets.')
  .option('--gen <mode>', 'Control when to run `gn gen`: on (default), off, or only', 'on')
  .option('-t|--target [target]', 'Build a specific ninja target')
  .option('--no-remote', 'Build without remote execution (entirely locally)')
  .allowUnknownOption()
  .action(async (ninjaArgs: string[], options: BuildOptions) => {
    try {
      const genMode = (() => {
        const fromOption = options.gen as GenMode;
        if (!['off', 'on', 'only'].includes(fromOption))
          fatal(`Invalid ${color.cmd('--gen')} value. Expected 'on', 'off', or 'only'.`);
        return fromOption;
      })();

      const config = evmConfig.current();

      const stampFile = buildStampFile(config);
      const lastBuildSucceeded = fs.existsSync(stampFile);
      fs.rmSync(stampFile, { force: true });

      reclient.setUsingRemote(options.remote);

      const winToolchainOverride = process.env['ELECTRON_DEPOT_TOOLS_WIN_TOOLCHAIN'];
      if (os.platform() === 'win32' && winToolchainOverride === '0') {
        config.reclient = 'none';
        reclient.setUsingRemote(false);
        console.warn(
          `${color.warn} Build without remote execution when defined ${color.config('ELECTRON_DEPOT_TOOLS_WIN_TOOLCHAIN=0')} in environment variables.`,
        );
      }

      reclient.downloadAndPrepareRBECredentialHelper(config);
      await siso.ensureBackendStarlark(config);
      ensureCrossClang(config);

      if (process.platform === 'darwin') {
        ensureSDK();
      }

      if (genMode === 'only') {
        await runGNGen(config);
        fs.writeFileSync(stampFile, '');
        return;
      }

      const buildTarget = options.target ?? evmConfig.getDefaultTarget();
      const exitCode = await runNinja(config, buildTarget, ninjaArgs, genMode, lastBuildSucceeded);
      if (exitCode === 0 && (genMode !== 'off' || lastBuildSucceeded)) {
        fs.writeFileSync(stampFile, '');
      }
      process.exit(exitCode);
    } catch (e) {
      fatal(e);
    }
  })
  .parse(process.argv);
