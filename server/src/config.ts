import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DshAgentMode = 'single' | 'multi';

export interface BridgeConfig {
  port: number;
  serverRoot: string;
  pluginDir: string;
  workspaceRoot: string;
  runtimeHome: string;
  dshAgentMode: DshAgentMode;
  dshExecutable?: string;
  pythonExecutable?: string;
  drivePollEnabled: boolean;
  drivePollMs: number;
  desktopProfileDir: string;
  desktopCredentialsPath: string;
}

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }
  return result;
}

function resolveDefaultPluginDir(): string {
  const desktopPlugin = path.join(
    os.homedir(),
    '.dsh',
    'profiles',
    'desktop',
    'node_modules',
    'mlops-pipeline-plugin',
  );
  return desktopPlugin;
}

export function loadBridgeConfig(): BridgeConfig {
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  const serverRoot = path.resolve(srcDir, '..');
  const envFilePath = path.join(serverRoot, '.env');
  const fileEnv = existsSync(envFilePath)
    ? parseDotEnv(readFileSync(envFilePath, 'utf8'))
    : {};

  const pick = (key: string): string | undefined => {
    const val = process.env[key] ?? fileEnv[key];
    return val && val.trim().length > 0 ? val.trim() : undefined;
  };

  const port = Number(pick('PORT') ?? '3001');
  const pluginDir = path.resolve(pick('MLOPS_PLUGIN_DIR') ?? resolveDefaultPluginDir());
  const workspaceRoot = path.resolve(
    pick('MLOPS_WORKSPACE_ROOT') ?? path.resolve(serverRoot, '..', 'workspaces'),
  );
  const runtimeHome = path.resolve(
    pick('BRIDGE_DSH_HOME') ?? path.join(serverRoot, '.dsh'),
  );
  const modeRaw = pick('BRIDGE_AGENT_MODE');
  const dshAgentMode: DshAgentMode = modeRaw === 'multi' ? 'multi' : 'single';
  const dshExecutable = pick('BRIDGE_DSH_EXECUTABLE');
  const pythonExecutable = pick('PYTHON_EXECUTABLE');
  const drivePollEnabled = pick('DRIVE_POLL_ENABLED') === 'true';
  const drivePollMs = Math.max(5_000, Number(pick('DRIVE_POLL_MS') ?? '30000') || 30_000);

  return {
    port: Number.isFinite(port) && port > 0 ? port : 3001,
    serverRoot,
    pluginDir,
    workspaceRoot,
    runtimeHome,
    dshAgentMode,
    ...(dshExecutable ? { dshExecutable } : {}),
    ...(pythonExecutable ? { pythonExecutable } : {}),
    drivePollEnabled,
    drivePollMs,
    desktopProfileDir: path.join(os.homedir(), '.dsh', 'profiles', 'desktop'),
    desktopCredentialsPath: path.join(os.homedir(), '.dsh', '.credentials.yaml'),
  };
}
