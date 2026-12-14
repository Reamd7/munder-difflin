/**
 * Environment construction for agent PTYs, as a pure function so the layering
 * is testable off-process (the same trick `buildMissingCliScript` uses for its
 * `platform` parameter).
 *
 * The layering rule, bottom to top:
 *   1. the inherited environment, minus the parent Claude session's identity
 *   2. the app's own defaults (PATH, terminal identity, locale)
 *   3. per-agent values (`opts.env`) — always win, even over the strip below
 */

/**
 * The app is often launched from INSIDE a Claude Code session (`npm run dev`
 * typed into a claude terminal), so that session's identity markers arrive via
 * `process.env` and would flow into every agent CLI. CLAUDE_CODE_CHILD_SESSION
 * makes the agent believe it is a child session and silently DISABLES
 * transcript saving ("Transcript saving is off — inherited
 * CLAUDE_CODE_CHILD_SESSION marker"), which breaks --resume for every agent of
 * that run: their sessions never reach disk (bit us live 2026-08-16/17 — no
 * worker transcript ever existed). The session id, pid, messaging socket+token,
 * effort, execpath and entrypoint likewise all describe the PARENT session,
 * never a fresh agent.
 *
 * Stripped by PREFIX rather than by name: the CLI grows new markers faster
 * than a hardcoded list keeps up (a five-name list was already seven short of
 * a live session's dump when review caught it). Agents are top-level sessions
 * regardless of how the app was launched, so they inherit NONE of the parent's
 * Claude identity.
 */
const CLAUDE_MARKER_RE = /^CLAUDE(CODE|_)/;

/**
 * Configuration, not identity: these share the prefix but are the OPERATOR's
 * own choices — where the CLI keeps its config, how it authenticates, which
 * backend serves it. An operator who exported them wants agents to see them,
 * and stripping them breaks agents in exactly the quiet way the strip above
 * exists to prevent. Everything session-scoped stays out of this list.
 */
const CLAUDE_CONFIG_KEEP = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX'
]);

export type EnvOverrides = Record<string, string | undefined>;

export function buildPtyEnv(
  parentEnv: NodeJS.ProcessEnv,
  userPath: string,
  agentEnv?: EnvOverrides,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  // Layer 1 — inherit, minus the parent session's Claude identity. Only this
  // layer is stripped: a marker set deliberately via `agentEnv` below survives,
  // so per-agent environment overrides (and future per-agent env features)
  // cannot be silently wiped by the strip.
  const fromNpmRun = typeof parentEnv.npm_lifecycle_event === 'string';
  const result: Record<string, string> = {};

  const appDefaults: Record<string, string> = {
    PATH: userPath,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    // Help apps that look for a real interactive shell
    FORCE_COLOR: '1',
    // A Finder/Dock-launched Electron app inherits NO locale from launchd
    // (`launchctl getenv LANG` is empty), so without this every child runs in
    // the C/POSIX locale — where macOS's CoreFoundation default text encoding
    // is Mac OS Roman (__CF_USER_TEXT_ENCODING=<uid>:0:0). Any locale-sensitive
    // tool an agent runs then decodes UTF-8 as MacRoman and paints mojibake
    // into the grid ("—" → "‚Äî"), which copy faithfully reproduces. This
    // terminal IS UTF-8 (xterm.js + Unicode11), so say so.
    //
    // LC_CTYPE only, deliberately: it is the character-encoding category. Using
    // LC_ALL would also override collation and date formatting for every user
    // who never exported a locale. A locale the user really did export wins.
    ...(platform === 'win32'
      ? {}
      : {
          LANG: parentEnv.LANG ?? 'en_US.UTF-8',
          LC_CTYPE:
            parentEnv.LC_ALL ?? parentEnv.LC_CTYPE ?? parentEnv.LANG ?? 'en_US.UTF-8'
        })
  };

  if (platform !== 'win32') {
    for (const [k, v] of Object.entries(parentEnv)) {
      if (v === undefined) continue;
      if (CLAUDE_MARKER_RE.test(k) && !CLAUDE_CONFIG_KEEP.has(k)) continue;
      if (fromNpmRun && (/^npm_/.test(k) || k === 'INIT_CWD')) continue;
      result[k] = v;
    }
    Object.assign(result, appDefaults);
    if (agentEnv) {
      for (const [k, v] of Object.entries(agentEnv)) {
        if (v === undefined) delete result[k];
        else result[k] = v;
      }
    }
    return result;
  }

  // Windows environment blocks are case-insensitive: writing two spellings of
  // the same key (e.g. `Path` + `PATH`, `HTTP_PROXY` + `http_proxy`, `NO_PROXY`
  // + `no_proxy`) into CreateProcess produces duplicate keys whose precedence
  // is undefined across runtimes. Deduplicate ALL keys case-insensitively across
  // every layer so higher-priority layers win cleanly and `undefined` overrides
  // genuinely delete inherited variables regardless of casing.
  const lowerToKey = new Map<string, string>();
  const applyEntry = (k: string, v: string | undefined, seenInLayer: Set<string>): void => {
    const lower = k.toLowerCase();
    const prevKey = lowerToKey.get(lower);
    if (v === undefined) {
      if (prevKey !== undefined) {
        delete result[prevKey];
        lowerToKey.delete(lower);
      }
      return;
    }
    const alreadyInLayer = seenInLayer.has(lower);
    if (prevKey !== undefined) {
      if (prevKey === k) {
        result[k] = v;
        seenInLayer.add(lower);
        return;
      }
      // Within the same layer, if a POSIX-compatibility lowercase twin repeats
      // the exact value just written (e.g. HTTP_PROXY + http_proxy), keep the
      // canonical first spelling instead of flipping casing.
      if (alreadyInLayer && result[prevKey] === v) {
        return;
      }
      delete result[prevKey];
    }
    result[k] = v;
    lowerToKey.set(lower, k);
    seenInLayer.add(lower);
  };

  const seenParent = new Set<string>();
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v === undefined) continue;
    if (CLAUDE_MARKER_RE.test(k) && !CLAUDE_CONFIG_KEEP.has(k)) continue;
    if (fromNpmRun && (/^npm_/.test(k) || k === 'INIT_CWD')) continue;
    applyEntry(k, v, seenParent);
  }

  const seenDefaults = new Set<string>();
  for (const [k, v] of Object.entries(appDefaults)) {
    applyEntry(k, v, seenDefaults);
  }

  if (agentEnv) {
    const seenAgent = new Set<string>();
    for (const [k, v] of Object.entries(agentEnv)) {
      applyEntry(k, v, seenAgent);
    }
  }

  return result;
}
