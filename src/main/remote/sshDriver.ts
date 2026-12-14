/**
 * SshRemoteDriver — Scheme A (Zero-daemon SSH PTY + `-R` reverse tunnel).
 *
 * Launches external Agent CLIs on any SSH-reachable host (Linux / macOS / Windows OpenSSH)
 * inside a single `ssh -tt -R 127.0.0.1:<rport>:127.0.0.1:<localWorkPort>` connection.
 * Materializes `md-work.cjs` and per-engine hook bridges via a compact base64-encoded
 * Node launcher so multi-line system prompts and paths never suffer shell-quoting corruption.
 */
import { spawn } from 'node:child_process';
import { expandTilde } from '../fs';
import {
  KNOWN_REMOTE_CLIS,
  type RemoteDirEntry,
  type RemoteListDirResult,
  type RemoteMachineRow,
  type RemoteMkdirResult,
  type RemoteProbeResult
} from '../../shared/remoteMachines';
import type { TicketDeliverySnapshot, VerificationCommandResult } from '../../shared/superagent';

export interface RemoteHookFile {
  relPath: string;
  content: string;
  /** Optional CLI flag injected before the materialized file path (e.g. `-e` for omp/pi, `--settings` for claude). */
  argFlag?: string;
  /** Optional env var set to the materialized file path (e.g. `GEMINI_CLI_SYSTEM_SETTINGS_PATH`). */
  envVar?: string;
  /** Optional env var set to the materialized file's directory (e.g. `CODEX_HOME`, `OPENCODE_CONFIG_DIR`). */
  envDirVar?: string;
  /** Number of parent directory hops above `path.dirname(dest)` for `envDirVar` (default 0). */
  envDirUp?: number;
}

export interface SshAgentSpawnInput {
  machine: RemoteMachineRow;
  agentId: string;
  remoteCwd: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  localWorkPort: number;
  workToken: string;
  mdWorkSource: string;
  hookFiles?: RemoteHookFile[];
  seedPrompt?: string;
  /** Deterministic override for unit tests. */
  remoteTunnelPort?: number;
}

export interface SshAgentSpawnPlan {
  command: string;
  args: string[];
  remoteTunnelPort: number;
  seedPrompt?: string;
}

const SAFE_SSH_HOST = /^[A-Za-z0-9@._:[\]-]+$/;

export function validateSshHost(host: string | null | undefined): string {
  const trimmed = String(host ?? '').trim();
  if (!trimmed) throw new Error('SSH host is empty');
  if (trimmed.startsWith('-')) throw new Error(`Unsafe SSH host (leading dash): ${trimmed}`);
  if (!SAFE_SSH_HOST.test(trimmed)) throw new Error(`Invalid SSH host: ${trimmed}`);
  return trimmed;
}

function splitSimpleArgs(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function buildSshBaseArgs(machine: RemoteMachineRow): string[] {
  const args: string[] = ['-o', 'BatchMode=yes'];
  if (machine.sshPort && machine.sshPort !== 22) {
    args.push('-p', String(machine.sshPort));
  }
  if (machine.sshIdentityFile) {
    args.push('-i', expandTilde(machine.sshIdentityFile));
  }
  for (const extra of splitSimpleArgs(machine.sshExtraArgs)) {
    args.push(extra);
  }
  return args;
}

/** POSIX shell bootstrap that enriches PATH with Homebrew, local bin, Bun, Volta,
 *  nvm (newest installed Node version), mise, asdf, and fnm shims, and fails fast
 *  with a clear diagnostic if `node` is still missing. */
export function buildRemotePosixPathBootstrap(): string {
  return [
    'NVM_BIN="$(ls -1d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1)"',
    'export PATH="${NVM_BIN:+$NVM_BIN:}$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.fnm/aliases/default/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.volta/bin:$PATH"',
    'command -v node >/dev/null 2>&1 || { echo "[munder-remote] node not found on remote PATH (checked standard dirs, nvm, mise, asdf, fnm)" >&2; exit 127; }'
  ].join('; ');
}

/** Compact remote Node launcher executed via `node -e <script> <base64Payload>`.
 *  Zero shell escaping hazards for multi-line prompts, quotes, or Windows/POSIX paths. */
const REMOTE_SSH_LAUNCHER = [
  'const fs=require("fs"),os=require("os"),path=require("path"),cp=require("child_process");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const safeId=String(cfg.agentId||"agent").replace(/[^A-Za-z0-9._-]/g,"-");',
  'const dir=path.join(os.homedir(),".munder-remote",safeId);',
  'const outboxDir=path.join(dir,"outbox");',
  'fs.mkdirSync(outboxDir,{recursive:true});',
  'const mdWork=path.join(dir,"md-work.cjs");',
  'if(cfg.mdWorkSource)fs.writeFileSync(mdWork,cfg.mdWorkSource,"utf8");',
  'const extra=[],hookEnv={};',
  'for(const hf of(cfg.hookFiles||[])){',
  'const cleanRel=String(hf.relPath||"").replace(/^[\\\\/]+/,"").split(/[\\\\/]+/).filter(s=>s&&s!=="."&&s!=="..").join(path.sep);',
  'if(!cleanRel)continue;',
  'const dest=path.join(dir,cleanRel);',
  'fs.mkdirSync(path.dirname(dest),{recursive:true});',
  'const txt=hf.content.replace(/\\{\\{MD_WORK_CLI\\}\\}/g,mdWork.replace(/\\\\/g,"/")).replace(/\\{\\{NODE_BIN\\}\\}/g,process.execPath.replace(/\\\\/g,"/")).replace(/\\{\\{AGENT_WORK_DIR\\}\\}/g,dir.replace(/\\\\/g,"/"));',
  'fs.writeFileSync(dest,txt,"utf8");',
  'if(hf.argFlag)extra.push(hf.argFlag,dest);',
  'if(hf.envVar)hookEnv[hf.envVar]=dest;',
  'if(hf.envDirVar){let d=path.dirname(dest);for(let i=0;i<(hf.envDirUp||0);i++)d=path.dirname(d);hookEnv[hf.envDirVar]=d;if(hf.envDirVar==="CODEX_HOME"){try{const srcAuth=path.join(os.homedir(),".codex","auth.json"),dstAuth=path.join(d,"auth.json");if(fs.existsSync(srcAuth)&&!fs.existsSync(dstAuth))fs.copyFileSync(srcAuth,dstAuth);}catch{}}}',
  '}',
  'let cwd=String(cfg.remoteCwd||"~");',
  'if(cwd==="~")cwd=os.homedir();else if(cwd.startsWith("~/")||cwd.startsWith("~\\\\"))cwd=path.join(os.homedir(),cwd.slice(2));',
  'if(!fs.existsSync(cwd)){console.error("[munder-remote] remote cwd does not exist: "+cwd);process.exit(1);}',
  'const noProxy=[process.env.NO_PROXY||process.env.no_proxy||"","127.0.0.1","localhost","::1"].filter(Boolean).join(",");',
  'const env={...process.env,...(cfg.env||{}),...hookEnv,MD_WORK_ENDPOINT:cfg.workEndpoint,MD_WORK_TOKEN:cfg.workToken,MD_WORK_CLI:mdWork,MD_WORKER_ID:cfg.agentId,AGENT_ID:cfg.agentId,MD_HIVE_OUTBOX:outboxDir,NO_PROXY:noProxy,no_proxy:noProxy};',
  'const fullArgs=[...extra,...(cfg.args||[])];',
  'if(cfg.useTmux&&process.platform!=="win32"){',
  'const chk=cp.spawnSync("tmux",["-V"],{stdio:"ignore"});',
  'if(chk.status===0){',
  'const sess="md-"+safeId.slice(0,24);',
  'const r=cp.spawnSync("tmux",["new-session","-A","-s",sess,"-c",cwd,"--",cfg.command,...fullArgs],{cwd,env,stdio:"inherit"});',
  'process.exit(r.status===null?1:r.status);',
  '}',
  '}',
  'const r=cp.spawnSync(cfg.command,fullArgs,{cwd,env,stdio:"inherit"});',
  'if(r.error){console.error("[munder-remote] failed to start "+cfg.command+": "+r.error.message);process.exit(127);}',
  'process.exit(r.status===null?0:r.status);'
].join('');

export function buildSshAgentSpawn(input: SshAgentSpawnInput): SshAgentSpawnPlan {
  const host = validateSshHost(input.machine.sshHost);
  const remotePort = input.remoteTunnelPort ?? (42000 + Math.floor(Math.random() * 15000));
  const payloadObj = {
    agentId: input.agentId,
    remoteCwd: input.remoteCwd || input.machine.defaultCwd || '~',
    command: input.command,
    args: input.args,
    env: input.env,
    workEndpoint: `http://127.0.0.1:${remotePort}`,
    workToken: input.workToken,
    mdWorkSource: input.mdWorkSource,
    hookFiles: input.hookFiles ?? [],
    useTmux: input.machine.keepaliveMode === 'tmux'
  };
  const b64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64');
  const launcherB64 = Buffer.from(REMOTE_SSH_LAUNCHER, 'utf8').toString('base64');
  const isRemoteWin = input.machine.platform === 'win32';
  const nodeRun = `node -e "eval(Buffer.from('${launcherB64}','base64').toString('utf8'))" "${b64}"`;
  const remoteCmd = isRemoteWin
    ? nodeRun
    : `${buildRemotePosixPathBootstrap()}; ${nodeRun}`;

  const sshArgs = [
    '-tt',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=no',
    '-R', `127.0.0.1:${remotePort}:127.0.0.1:${input.localWorkPort}`,
    ...buildSshBaseArgs(input.machine),
    host,
    remoteCmd
  ];
  return {
    command: 'ssh',
    args: sshArgs,
    remoteTunnelPort: remotePort,
    ...(input.seedPrompt ? { seedPrompt: input.seedPrompt } : {})
  };
}

const REMOTE_PROBE_SCRIPT = [
  'const os=require("os"),fs=require("fs"),path=require("path");',
  `const clis=${JSON.stringify([...KNOWN_REMOTE_CLIS])};`,
  'const home=os.homedir();',
  'const nvmBins=[];try{const nr=path.join(home,".nvm","versions","node");if(fs.existsSync(nr)){for(const v of fs.readdirSync(nr).sort().reverse()){const b=path.join(nr,v,"bin");if(fs.existsSync(b))nvmBins.push(b);}}}catch{}',
  'const extra=process.platform==="win32"?[path.join(process.env.APPDATA||"","npm"),path.join(process.env.LOCALAPPDATA||"","Tern","omp","bin"),path.join(process.env.LOCALAPPDATA||"","agy","bin"),path.join(home,".bun","bin"),path.join(home,".local","bin"),process.env.NVM_SYMLINK||""]:[...nvmBins,path.join(home,".local","share","mise","shims"),path.join(home,".asdf","shims"),path.join(home,".local","share","fnm","aliases","default","bin"),path.join(home,".fnm","aliases","default","bin"),"/opt/homebrew/bin","/usr/local/bin",path.join(home,".local","bin"),path.join(home,".bun","bin"),path.join(home,".volta","bin")];',
  'const dirs=[...(process.env.PATH||"").split(path.delimiter),...extra].filter(Boolean);',
  'const exts=process.platform==="win32"?[".exe",".cmd",".bat",""]:[""];',
  'const found=clis.filter(c=>dirs.some(d=>exts.some(e=>{try{return fs.statSync(path.join(d,c+e)).isFile();}catch{return false;}})));',
  'console.log("__MD_PROBE__"+JSON.stringify({platform:process.platform,arch:process.arch,hostname:os.hostname(),defaultCwd:home,detectedClis:found}));'
].join('');

export function parseSshProbeOutput(stdout: string): Omit<RemoteProbeResult, 'ok' | 'latencyMs'> | null {
  const marker = '__MD_PROBE__';
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) return null;
  const line = stdout.slice(idx + marker.length).split(/\r?\n/)[0]?.trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as {
      platform?: string;
      arch?: string;
      hostname?: string;
      defaultCwd?: string;
      detectedClis?: string[];
    };
    return {
      platform: typeof parsed.platform === 'string' ? parsed.platform : null,
      arch: typeof parsed.arch === 'string' ? parsed.arch : null,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : null,
      defaultCwd: typeof parsed.defaultCwd === 'string' ? parsed.defaultCwd : undefined,
      detectedClis: Array.isArray(parsed.detectedClis) ? parsed.detectedClis.filter((x) => typeof x === 'string') : []
    };
  } catch {
    return null;
  }
}

export async function probeSshMachine(machine: RemoteMachineRow, timeoutMs = 10_000): Promise<RemoteProbeResult> {
  let host: string;
  try {
    host = validateSshHost(machine.sshHost);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const started = Date.now();
  const scriptB64 = Buffer.from(REMOTE_PROBE_SCRIPT, 'utf8').toString('base64');
  const remoteCmd = machine.platform === 'win32'
    ? `node -e "eval(Buffer.from('${scriptB64}','base64').toString('utf8'))"`
    : `${buildRemotePosixPathBootstrap()}; node -e "eval(Buffer.from('${scriptB64}','base64').toString('utf8'))"`;
  const args = [
    '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...buildSshBaseArgs(machine),
    host,
    remoteCmd
  ];
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res: RemoteProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish({ ok: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, error: `SSH probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => { stdout += c; });
    child.stderr?.on('data', (c: string) => { stderr += c; });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const latencyMs = Date.now() - started;
      const parsed = parseSshProbeOutput(stdout);
      if (code === 0 && parsed) {
        finish({ ok: true, latencyMs, ...parsed });
      } else {
        const msg = stderr.trim() || stdout.trim() || `ssh exited with code ${code ?? 'unknown'}`;
        finish({ ok: false, latencyMs, error: msg.slice(0, 400) });
      }
    });
  });
}

const REMOTE_SSH_VERIFY_SCRIPT = [
  'const fs=require("fs"),os=require("os"),path=require("path"),cp=require("child_process");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'let cwd=String(cfg.cwd||"~");',
  'if(cwd==="~")cwd=os.homedir();else if(cwd.startsWith("~/")||cwd.startsWith("~\\\\"))cwd=path.join(os.homedir(),cwd.slice(2));',
  'function detect(){const out=[];const pj=path.join(cwd,"package.json");if(fs.existsSync(pj)){try{const s=(JSON.parse(fs.readFileSync(pj,"utf8")).scripts)||{};const pm=fs.existsSync(path.join(cwd,"pnpm-lock.yaml"))?"pnpm":fs.existsSync(path.join(cwd,"yarn.lock"))?"yarn":"npm";const tc=s.typecheck?"typecheck":s["type-check"]?"type-check":null;if(tc&&!/\\bwatch\\b/i.test(s[tc]))out.push(pm+" run "+tc);if(typeof s.test==="string"&&s.test.trim()&&!/no test specified/i.test(s.test)&&!/\\bwatch\\b/i.test(s.test))out.push(pm+" test");if(out.length)return out;}catch{}}if(fs.existsSync(path.join(cwd,"Cargo.toml")))return["cargo check"];if(fs.existsSync(path.join(cwd,"go.mod")))return["go test ./..."];if(fs.existsSync(path.join(cwd,"pyproject.toml"))||fs.existsSync(path.join(cwd,"pytest.ini")))return["pytest"];return[];}',
  'const cmds=(cfg.commands&&cfg.commands.length===1&&cfg.commands[0]==="__AUTO__")?detect():(cfg.commands||[]);',
  'const results=[];const isWin=process.platform==="win32";',
  'for(const cmd of cmds){const t0=Date.now();const r=cp.spawnSync(isWin?(process.env.ComSpec||"cmd.exe"):"/bin/sh",isWin?["/d","/s","/c",\'"\'+cmd+\'"\']:["-c",cmd],{cwd,env:{...process.env,CI:"1"},encoding:"utf8",timeout:cfg.timeoutMs||90000,maxBuffer:4*1024*1024,windowsHide:true,...(isWin?{windowsVerbatimArguments:true}:{})});const out=((r.stdout||"")+(r.stderr||"")).slice(-12000).trim();const timedOut=Boolean(r.error&&r.error.code==="ETIMEDOUT");results.push({command:cmd,exitCode:timedOut?null:(typeof r.status==="number"?r.status:1),ok:!timedOut&&r.status===0,durationMs:Date.now()-t0,outputTail:out,...(timedOut?{timedOut:true}:{})});}',
  'console.log("__MD_VERIFY__"+JSON.stringify({results}));'
].join('');

const REMOTE_SSH_DIFF_SCRIPT = [
  'const fs=require("fs"),os=require("os"),path=require("path"),cp=require("child_process");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'let cwd=String(cfg.cwd||"~");',
  'if(cwd==="~")cwd=os.homedir();else if(cwd.startsWith("~/")||cwd.startsWith("~\\\\"))cwd=path.join(os.homedir(),cwd.slice(2));',
  'function git(a){const r=cp.spawnSync("git",a,{cwd,encoding:"utf8",timeout:15000,maxBuffer:4*1024*1024,windowsHide:true});return{ok:r.status===0,out:r.stdout||""};}',
  'const snap={workspaceCwd:cwd,remoteMachineId:null,branch:null,baseBranch:null,headSha:null,isWorktree:false,mainRepoRoot:null,dirty:false,aheadCount:0,files:[],totalAdditions:0,totalDeletions:0,truncated:false};',
  'const inside=git(["rev-parse","--is-inside-work-tree"]);',
  'if(inside.ok&&inside.out.trim()==="true"){',
  'const br=git(["rev-parse","--abbrev-ref","HEAD"]),sha=git(["rev-parse","HEAD"]),st=git(["status","--porcelain=v1"]);',
  'snap.branch=br.ok&&br.out.trim()!=="HEAD"?br.out.trim():null;snap.headSha=sha.ok?sha.out.trim():null;snap.dirty=st.ok&&st.out.trim().length>0;',
  'const target=snap.headSha?"HEAD":"--cached";',
  'const num=git(["diff","--numstat",target]),ns=git(["diff","--name-status",target]),df=git(["diff","--no-color",target]);',
  'const sm=new Map();if(ns.ok)for(const l of ns.out.split(/\\r?\\n/)){if(!l.trim())continue;const c=l.split("\\t");const k=(c[0]||"M")[0];const s=k==="A"?"added":k==="D"?"deleted":(k==="R"||k==="C")?"renamed":"modified";if((k==="R"||k==="C")&&c[2])sm.set(c[2],s);else if(c[1])sm.set(c[1],s);}',
  'const dm=new Map();if(df.ok)for(const p of df.out.split(/^diff --git /m)){if(!p.trim())continue;const full="diff --git "+p;const fl=full.split(/\\r?\\n/,1)[0]||"";const m=/^diff --git (?:"a\\/(.+?)"|a\\/(.+?)) (?:"b\\/(.+?)"|b\\/(.+?))$/.exec(fl);const k=m?(m[3]||m[4]||m[1]||m[2]):null;if(k)dm.set(k,full);}',
  'let tot=0;if(num.ok)for(const l of num.out.split(/\\r?\\n/)){if(!l.trim())continue;const p=l.split("\\t");if(p.length<3)continue;const bin=p[0]==="-"||p[1]==="-";const a=bin?0:(parseInt(p[0],10)||0),d=bin?0:(parseInt(p[1],10)||0);const fp=p.slice(2).join("\\t");let fd=dm.get(fp)||"";if(fd.length>32000)fd=fd.slice(0,32000)+"\\n... (truncated)";if(tot+fd.length>160000){fd="(snapshot truncated)";snap.truncated=true;}tot+=fd.length;snap.totalAdditions+=a;snap.totalDeletions+=d;snap.files.push({path:fp,status:sm.get(fp)||"modified",additions:a,deletions:d,diff:fd,...(bin?{binary:true}:{})});}',
  '}',
  'console.log("__MD_DIFF__"+JSON.stringify({snapshot:snap}));'
].join('');

function runSshNodeScript<T>(
  machine: RemoteMachineRow,
  scriptSource: string,
  payload: Record<string, unknown>,
  marker: string,
  timeoutMs: number
): Promise<{ ok: boolean; data?: T; error?: string }> {
  let host: string;
  try { host = validateSshHost(machine.sshHost); } catch (e) {
    return Promise.resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  const scriptB64 = Buffer.from(scriptSource, 'utf8').toString('base64');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const nodeRun = `node -e "eval(Buffer.from('${scriptB64}','base64').toString('utf8'))" "${payloadB64}"`;
  const remoteCmd = machine.platform === 'win32'
    ? nodeRun
    : `${buildRemotePosixPathBootstrap()}; ${nodeRun}`;
  const args = [
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...buildSshBaseArgs(machine),
    host,
    remoteCmd
  ];
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (v: { ok: boolean; data?: T; error?: string }) => { if (!settled) { settled = true; resolve(v); } };
    let child: ReturnType<typeof spawn>;
    try { child = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
      finish({ ok: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, error: `SSH command timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => { stdout += c; });
    child.stderr?.on('data', (c: string) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: err.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const idx = stdout.lastIndexOf(marker);
      if (code === 0 && idx >= 0) {
        const line = stdout.slice(idx + marker.length).split(/\r?\n/)[0]?.trim();
        try {
          finish({ ok: true, data: JSON.parse(line || '{}') as T });
          return;
        } catch { /* fall through */ }
      }
      finish({ ok: false, error: stderr.trim() || stdout.trim() || `ssh exited with code ${code ?? 'unknown'}` });
    });
  });
}

export async function runSshRepoVerify(
  machine: RemoteMachineRow,
  cwd: string,
  commands: string[],
  timeoutMs = 90_000
): Promise<{ ok: boolean; results?: VerificationCommandResult[]; error?: string }> {
  const out = await runSshNodeScript<{ results?: VerificationCommandResult[] }>(
    machine,
    REMOTE_SSH_VERIFY_SCRIPT,
    { cwd, commands, timeoutMs },
    '__MD_VERIFY__',
    Math.max(20_000, timeoutMs * Math.max(1, commands.length) + 15_000)
  );
  if (!out.ok) return { ok: false, error: out.error };
  return { ok: true, results: Array.isArray(out.data?.results) ? out.data.results : [] };
}

export async function collectSshRepoDiff(
  machine: RemoteMachineRow,
  cwd: string
): Promise<{
  ok: boolean;
  snapshot?: Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'>;
  error?: string;
}> {
  const out = await runSshNodeScript<{
    snapshot?: Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'>;
  }>(
    machine,
    REMOTE_SSH_DIFF_SCRIPT,
    { cwd },
    '__MD_DIFF__',
    30_000
  );
  if (!out.ok || !out.data?.snapshot) return { ok: false, error: out.error ?? 'SSH diff snapshot failed' };
  return { ok: true, snapshot: out.data.snapshot };
}

export const REMOTE_SSH_LIST_DIR_SCRIPT = [
  'const fs=require("fs"),os=require("os"),path=require("path");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const expand=(p)=>{if(!p||typeof p!=="string")return os.homedir();if(p==="~")return os.homedir();if(p.startsWith("~/")||p.startsWith("~\\\\"))return path.join(os.homedir(),p.slice(2));return p;};',
  'try{',
  'let home=os.homedir();try{home=fs.realpathSync(home);}catch{}',
  'const req=typeof cfg.path==="string"&&cfg.path.trim()?cfg.path.trim():home;',
  'let target=path.resolve(expand(req));try{target=fs.realpathSync(target);}catch{}',
  'const st=fs.statSync(target);',
  'if(!st.isDirectory())throw new Error("Path is not a directory: "+target);',
  'const dirents=fs.readdirSync(target,{withFileTypes:true});',
  'const entries=[];',
  'for(const ent of dirents){',
  'if(!cfg.showHidden&&ent.name.startsWith("."))continue;',
  'const full=path.join(target,ent.name);',
  'let isDir=ent.isDirectory();',
  'if(!isDir&&ent.isSymbolicLink()){try{isDir=fs.statSync(full).isDirectory();}catch{isDir=false;}}',
  'if(!isDir)continue;',
  'let isGitRepo=false;try{isGitRepo=fs.existsSync(path.join(full,".git"));}catch{}',
  'entries.push({name:ent.name,path:full,isDir:true,isGitRepo});',
  '}',
  'entries.sort((a,b)=>a.name.localeCompare(b.name,undefined,{sensitivity:"base"}));',
  'const pCand=path.dirname(target);const parent=pCand&&pCand!==target?pCand:null;',
  'console.log("__MD_LIST_DIR__"+JSON.stringify({ok:true,cwd:target,parent,home,platform:process.platform,entries:entries.slice(0,1000)}));',
  '}catch(e){',
  'console.log("__MD_LIST_DIR__"+JSON.stringify({ok:false,error:e&&e.message?e.message:String(e)}));',
  '}'
].join('');

export const REMOTE_SSH_MKDIR_SCRIPT = [
  'const fs=require("fs"),os=require("os"),path=require("path");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const expand=(p)=>{if(!p||typeof p!=="string")return "";if(p==="~")return os.homedir();if(p.startsWith("~/")||p.startsWith("~\\\\"))return path.join(os.homedir(),p.slice(2));return p;};',
  'try{',
  'const raw=typeof cfg.path==="string"?cfg.path.trim():"";',
  'if(!raw)throw new Error("Directory path is required");',
  'if(/[\\x00-\\x1f]/.test(raw))throw new Error("Directory path contains invalid control characters");',
  'const target=path.resolve(expand(raw));',
  'try{const ex=fs.statSync(target);if(!ex.isDirectory())throw new Error("Path exists and is not a directory: "+target);}catch(err){if(err&&err.code!=="ENOENT")throw err;}',
  'fs.mkdirSync(target,{recursive:true});',
  'let finalPath=target;try{finalPath=fs.realpathSync(target);}catch{}',
  'console.log("__MD_MKDIR__"+JSON.stringify({ok:true,path:finalPath}));',
  '}catch(e){',
  'console.log("__MD_MKDIR__"+JSON.stringify({ok:false,error:e&&e.message?e.message:String(e)}));',
  '}'
].join('');

export async function listSshRemoteDir(
  machine: RemoteMachineRow,
  dirPath?: string,
  showHidden = false,
  timeoutMs = 15_000
): Promise<RemoteListDirResult> {
  const out = await runSshNodeScript<{
    ok?: boolean;
    cwd?: string;
    parent?: string | null;
    home?: string;
    platform?: string;
    entries?: RemoteDirEntry[];
    error?: string;
  }>(
    machine,
    REMOTE_SSH_LIST_DIR_SCRIPT,
    { path: dirPath?.trim() || machine.defaultCwd || '~', showHidden: Boolean(showHidden) },
    '__MD_LIST_DIR__',
    timeoutMs
  );
  if (!out.ok || !out.data) return { ok: false, error: out.error ?? 'SSH listDir failed' };
  if (out.data.ok === false) return { ok: false, error: out.data.error ?? 'SSH listDir failed' };
  return {
    ok: true,
    cwd: typeof out.data.cwd === 'string' ? out.data.cwd : undefined,
    parent: typeof out.data.parent === 'string' ? out.data.parent : null,
    home: typeof out.data.home === 'string' ? out.data.home : undefined,
    platform: typeof out.data.platform === 'string' ? out.data.platform : undefined,
    entries: Array.isArray(out.data.entries) ? out.data.entries : []
  };
}

export async function mkdirSshRemoteDir(
  machine: RemoteMachineRow,
  dirPath: string,
  timeoutMs = 15_000
): Promise<RemoteMkdirResult> {
  const trimmed = String(dirPath ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Directory path is required' };
  if (/[\x00-\x1f]/.test(trimmed)) return { ok: false, error: 'Directory path contains invalid control characters' };
  const out = await runSshNodeScript<{ ok?: boolean; path?: string; error?: string }>(
    machine,
    REMOTE_SSH_MKDIR_SCRIPT,
    { path: trimmed },
    '__MD_MKDIR__',
    timeoutMs
  );
  if (!out.ok || !out.data) return { ok: false, error: out.error ?? 'SSH mkdir failed' };
  if (out.data.ok === false) return { ok: false, error: out.data.error ?? 'SSH mkdir failed' };
  return { ok: true, path: typeof out.data.path === 'string' ? out.data.path : trimmed };
}

export type RemoteWorkspaceFsOp =
  | 'fs.wsListDir'
  | 'fs.wsReadFile'
  | 'fs.wsReadBinary'
  | 'fs.wsWriteFile'
  | 'fs.wsMkdir'
  | 'fs.wsCreateFile'
  | 'fs.wsRename'
  | 'fs.wsDelete'
  | 'fs.wsSearch'
  | 'fs.wsStatAbs';

export const REMOTE_SSH_WS_FS_SCRIPT = [
  '(()=>{',
  'const fs=require("fs"),os=require("os"),path=require("path");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const op=cfg.op,p=cfg.payload||{};',
  'const expand=(x)=>{if(typeof x!=="string")return "";const t=x.trim();if(t==="~")return os.homedir();if(t.startsWith("~/")||t.startsWith("~\\\\"))return path.join(os.homedir(),t.slice(2));return t;};',
  'const out=(obj)=>console.log("__MD_WS_FS__"+JSON.stringify(obj));',
  'const badName=(r)=>{if(typeof r!=="string"||!r||!r.trim())return"name is empty";if(r.includes("\\0"))return"name contains a null byte";if(r.length>1024)return"name is too long";const ps=r.split(/[\\\\/]/).filter(Boolean);if(!ps.length)return"name is empty";for(const x of ps){if(x==="."||x==="..")return"name contains a path segment that is not a name";if(x.trim()!==x)return"name starts or ends with a space";}return null;};',
  'const safeResolve=(root,rel)=>{if(typeof root!=="string"||!root.trim()||root.includes("\\0")||typeof rel!=="string"||rel.includes("\\0"))return null;const absRoot=path.resolve(expand(root));const rc=rel.replace(/\\\\/g,"/");const absPath=path.isAbsolute(rc)?path.normalize(rc):path.resolve(absRoot,rc);const rl=path.relative(absRoot,absPath);if(rl.startsWith("..")||path.isAbsolute(rl))return null;let realRoot;try{realRoot=fs.realpathSync(absRoot);}catch{return null;}let probe=absPath,tail=[],can=null;for(;;){try{const r=fs.realpathSync(probe);const f=tail.length?path.resolve(r,...tail):r;const d=path.relative(realRoot,f);if(d.startsWith("..")||path.isAbsolute(d))return null;can=f;break;}catch(e){if(!e||e.code!=="ENOENT")return null;const par=path.dirname(probe);if(par===probe)return null;tail.unshift(path.basename(probe));probe=par;}}if(!can)return null;let cur=realRoot;for(const part of path.relative(realRoot,can).split(path.sep).filter(Boolean)){cur=path.resolve(cur,part);try{if(fs.lstatSync(cur).isSymbolicLink())return null;}catch(e){if(e&&e.code==="ENOENT")break;return null;}}return{realRoot,abs:can};};',
  'const mimes={".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".gif":"image/gif",".webp":"image/webp",".svg":"image/svg+xml",".bmp":"image/bmp",".ico":"image/x-icon",".avif":"image/avif"};',
  'const skip=new Set([".git","node_modules","dist","out","build","coverage",".next",".nuxt",".cache",".turbo",".parcel-cache","__pycache__",".venv","venv",".mypy_cache",".pytest_cache","target","vendor","Pods",".gradle",".dart_tool"]);',
  'try{',
  'if(op==="fs.wsStatAbs"){const raw=typeof p.path==="string"?p.path:"";if(!raw||raw.length>4096||raw.includes("\\0"))return out({exists:false,isFile:false,path:""});const ex=expand(raw);if(!path.isAbsolute(ex))return out({exists:false,isFile:false,path:raw});const abs=path.resolve(ex);try{const s=fs.statSync(abs);return out({exists:true,isFile:s.isFile(),path:abs});}catch{return out({exists:false,isFile:false,path:abs});}}',
  'const root=typeof p.root==="string"?p.root:"",rel=typeof p.rel==="string"?p.rel:"";',
  'if(op==="fs.wsListDir"){const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});const names=fs.readdirSync(r.abs);const entries=names.map((n)=>{try{const s=fs.statSync(path.join(r.abs,n));return{name:n,isDir:s.isDirectory(),size:s.size,mtime:s.mtimeMs};}catch{return{name:n,isDir:false,size:0,mtime:0};}}).sort((a,b)=>a.isDir!==b.isDir?(a.isDir?-1:1):a.name.localeCompare(b.name));return out({ok:true,entries,path:r.abs});}',
  'if(op==="fs.wsReadFile"){const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});const s=fs.statSync(r.abs);if(!s.isFile())return out({ok:false,error:"not a regular file"});if(s.size>2*1024*1024)return out({ok:false,error:"file too large ("+(s.size/1048576).toFixed(1)+" MB)"});const b=fs.readFileSync(r.abs);if(b.includes(0))return out({ok:false,error:"binary file (not displayable)"});return out({ok:true,content:b.toString("utf8"),path:r.abs,size:s.size});}',
  'if(op==="fs.wsReadBinary"){const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});const s=fs.statSync(r.abs);if(!s.isFile())return out({ok:false,error:"not a regular file"});if(s.size>10*1024*1024)return out({ok:false,error:"file too large ("+(s.size/1048576).toFixed(1)+" MB)"});const b=fs.readFileSync(r.abs);return out({ok:true,base64:b.toString("base64"),mime:mimes[path.extname(r.abs).toLowerCase()]||"application/octet-stream",path:r.abs,size:s.size});}',
  'if(op==="fs.wsWriteFile"){if(typeof p.content!=="string")return out({ok:false,error:"invalid content"});const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});fs.writeFileSync(r.abs,p.content,"utf8");return out({ok:true,path:r.abs});}',
  'if(op==="fs.wsMkdir"){const b=badName(rel);if(b)return out({ok:false,error:b});const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});fs.mkdirSync(r.abs,{recursive:false});return out({ok:true,path:r.abs,rel});}',
  'if(op==="fs.wsCreateFile"){const b=badName(rel);if(b)return out({ok:false,error:b});const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});const fd=fs.openSync(r.abs,"wx");fs.closeSync(fd);return out({ok:true,path:r.abs,rel});}',
  'if(op==="fs.wsRename"){const f=typeof p.from==="string"?p.from:"",t=typeof p.to==="string"?p.to:"";const b=badName(f)||badName(t);if(b)return out({ok:false,error:b});const fr=safeResolve(root,f),tr=safeResolve(root,t);if(!fr||!tr)return out({ok:false,error:"path escapes root"});if(fr.abs===tr.abs)return out({ok:true,path:tr.abs,rel:t});try{fs.statSync(tr.abs);return out({ok:false,error:"already exists"});}catch{}try{fs.statSync(path.dirname(tr.abs));}catch{return out({ok:false,error:"the folder above it does not exist"});}fs.renameSync(fr.abs,tr.abs);return out({ok:true,path:tr.abs,rel:t});}',
  'if(op==="fs.wsDelete"){if(!rel.trim()||rel.includes("\\0"))return out({ok:false,error:"invalid args"});const r=safeResolve(root,rel);if(!r)return out({ok:false,error:"path escapes root"});if(r.abs===r.realRoot)return out({ok:false,error:"that is the workspace itself"});fs.rmSync(r.abs,{recursive:true,force:false});return out({ok:true,path:r.abs});}',
  'if(op==="fs.wsSearch"){const q=typeof p.query==="string"?p.query:"",o=p.opts||{};const rr=safeResolve(root,"");if(!rr)return out({ok:false,error:"path escapes root"});if(!q)return out({ok:true,hits:[],truncated:false,filesScanned:0});let src=o.regex?q:q.replace(/[.*+?^${}()|[\\]\\\\]/g,"\\\\$&");if(o.wholeWord)src="\\\\b(?:"+src+")\\\\b";let rx;try{rx=new RegExp(src,o.caseSensitive?"g":"gi");}catch(e){return out({ok:false,error:e&&e.message?e.message:"bad pattern"});}const maxH=Math.min(Math.max(Number(o.maxHits)||500,1),5000),dl=Date.now()+Math.min(Math.max(Number(o.timeBudgetMs)||5000,250),30000);const hits=[];let filesScanned=0,truncated=false;const walk=(da,dr)=>{if(truncated)return;let ents;try{ents=fs.readdirSync(da,{withFileTypes:true});}catch{return;}for(const e of ents){if(truncated)return;if(Date.now()>dl){truncated=true;return;}const cr=dr?dr+"/"+e.name:e.name;if(e.isDirectory()){if(skip.has(e.name))continue;walk(path.join(da,e.name),cr);continue;}if(!e.isFile())continue;let buf;try{const st=fs.statSync(path.join(da,e.name));if(st.size>1048576)continue;buf=fs.readFileSync(path.join(da,e.name));}catch{continue;}if(buf.subarray(0,8192).includes(0))continue;filesScanned++;const ls=buf.toString("utf8").split("\\n");for(let i=0;i<ls.length;i++){const ln=ls[i];rx.lastIndex=0;let m;while((m=rx.exec(ln))!==null){hits.push({rel:cr,line:i+1,col:m.index+1,text:ln.length>400?ln.slice(0,400)+"…":ln,length:m[0].length});if(hits.length>=maxH){truncated=true;return;}if(m[0].length===0)rx.lastIndex++;}}}};walk(rr.abs,"");return out({ok:true,hits,truncated,filesScanned});}',
  'out({ok:false,error:"unsupported workspace fs op: "+op});',
  '}catch(e){if(e&&e.code==="EEXIST")return out({ok:false,error:"already exists"});if(e&&e.code==="ENOENT")return out({ok:false,error:"not found"});out({ok:false,error:e&&e.message?e.message:String(e)});}',
  '})();'
].join('');

export async function runSshWorkspaceFsOp<T extends Record<string, unknown>>(
  machine: RemoteMachineRow,
  op: RemoteWorkspaceFsOp,
  payload: Record<string, unknown>,
  timeoutMs = 20_000
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const out = await runSshNodeScript<T>(
    machine,
    REMOTE_SSH_WS_FS_SCRIPT,
    { op, payload },
    '__MD_WS_FS__',
    timeoutMs
  );
  if (!out.ok || !out.data) return { ok: false, error: out.error ?? `SSH ${op} failed` };
  return { ok: true, data: out.data };
}

export type RemoteWorkspaceGitOp =
  | 'git.wsIsRepo'
  | 'git.wsBranch'
  | 'git.wsStatus'
  | 'git.wsLog'
  | 'git.wsBranches'
  | 'git.wsAheadBehind';

export const REMOTE_SSH_WS_GIT_SCRIPT = [
  '(()=>{',
  'const fs=require("fs"),os=require("os"),path=require("path"),cp=require("child_process");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const op=cfg.op,p=cfg.payload||{};',
  'const expand=(x)=>{if(typeof x!=="string")return "";const t=x.trim();if(t==="~")return os.homedir();if(t.startsWith("~/")||t.startsWith("~\\\\"))return path.join(os.homedir(),t.slice(2));return t;};',
  'const out=(obj)=>console.log("__MD_WS_GIT__"+JSON.stringify(obj));',
  'const run=(cwd,args)=>{const r=cp.spawnSync("git",args,{cwd,encoding:"utf8",timeout:10000,maxBuffer:8*1024*1024,windowsHide:true});if(r.error)return{ok:false,stdout:"",error:r.error.message||String(r.error)};if(r.status!==0)return{ok:false,stdout:String(r.stdout||""),error:String(r.stderr||"").trim()||("git exited "+r.status)};return{ok:true,stdout:String(r.stdout||"")};};',
  'try{',
  'const rawCwd=typeof p.cwd==="string"?p.cwd.trim():"";',
  'if(!rawCwd||rawCwd.includes("\\0"))return out({ok:false,error:"invalid cwd"});',
  'const cwd=path.resolve(expand(rawCwd));',
  'if(!fs.existsSync(cwd))return out(op==="git.wsIsRepo"?{ok:true,isRepo:false}:{ok:false,error:"directory not found: "+cwd});',
  'if(op==="git.wsIsRepo"){const r=run(cwd,["rev-parse","--is-inside-work-tree"]);return out({ok:true,isRepo:r.ok&&r.stdout.trim()==="true"});}',
  'if(op==="git.wsBranch"){const r=run(cwd,["symbolic-ref","--short","HEAD"]);if(r.ok)return out({ok:true,current:r.stdout.trim()||null,detached:false});const s=run(cwd,["rev-parse","--short","HEAD"]);if(s.ok)return out({ok:true,current:s.stdout.trim()||null,detached:true});return out({ok:false,error:s.error||r.error||"git branch failed"});}',
  'if(op==="git.wsStatus"){const r=run(cwd,["status","--porcelain=v1","-uall"]);if(!r.ok)return out({ok:false,error:r.error||"git status failed"});const staged=[],unstaged=[],untracked=[];for(const l of r.stdout.split(/\\r?\\n/)){if(l.length<4)continue;const x=l[0],y=l[1];let f=l.slice(3);if(f.includes(" -> "))f=f.split(" -> ").pop()||f;if(x==="?"&&y==="?"){untracked.push(f);continue;}if(x!==" "&&x!=="?")staged.push({path:f,index:x,worktree:y});if(y!==" "&&y!=="?")unstaged.push({path:f,index:x,worktree:y});}return out({ok:true,staged,unstaged,untracked});}',
  'if(op==="git.wsLog"){const n=Math.min(500,Math.max(1,Number(p.n)||50));const r=run(cwd,["log","--all","--max-count="+n,"--topo-order","--format=%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%at%x1f%D%x1e"]);if(!r.ok){if(/does not have any commits/i.test(r.error||""))return out({ok:true,commits:[]});return out({ok:false,error:r.error||"git log failed"});}const commits=r.stdout.split("\\x1e").map((x)=>x.trim()).filter(Boolean).map((rec)=>{const[sha,shortSha,ps,subject,author,ts,rs]=rec.split("\\x1f");return{sha,shortSha,parents:ps?ps.split(" ").filter(Boolean):[],subject,author,time:Number(ts)||0,refs:rs?rs.split(",").map((z)=>z.trim()).filter(Boolean).map((z)=>z.replace(/^HEAD -> /,"")):[]};});return out({ok:true,commits});}',
  'if(op==="git.wsBranches"){const r=run(cwd,["branch","-a","--format=%(HEAD)%09%(refname:short)%09%(refname)"]);if(!r.ok)return out({ok:false,error:r.error||"git branches failed"});const local=[],remote=[];let current=null;for(const l of r.stdout.split(/\\r?\\n/)){if(!l.trim())continue;const[h,sn,fr]=l.split("\\t");if(!sn)continue;if(h==="*")current=sn;if(fr&&fr.startsWith("refs/remotes/")){if(!sn.endsWith("/HEAD"))remote.push(sn);}else local.push(sn);}return out({ok:true,local,remote,current});}',
  'if(op==="git.wsAheadBehind"){const up=run(cwd,["rev-parse","--abbrev-ref","--symbolic-full-name","@{u}"]);if(!up.ok)return out({ok:true,ahead:0,behind:0,upstream:null});const upstream=up.stdout.trim()||null;const lr=run(cwd,["rev-list","--left-right","--count","HEAD...@{u}"]);if(!lr.ok)return out({ok:true,ahead:0,behind:0,upstream});const[a,b]=lr.stdout.trim().split(/\\s+/);return out({ok:true,ahead:Number(a)||0,behind:Number(b)||0,upstream});}',
  'out({ok:false,error:"unsupported workspace git op: "+op});',
  '}catch(e){out({ok:false,error:e&&e.message?e.message:String(e)});}',
  '})();'
].join('');

export async function runSshWorkspaceGitOp<T extends Record<string, unknown>>(
  machine: RemoteMachineRow,
  op: RemoteWorkspaceGitOp,
  payload: Record<string, unknown>,
  timeoutMs = 15_000
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const out = await runSshNodeScript<T>(
    machine,
    REMOTE_SSH_WS_GIT_SCRIPT,
    { op, payload },
    '__MD_WS_GIT__',
    timeoutMs
  );
  if (!out.ok || !out.data) return { ok: false, error: out.error ?? `SSH ${op} failed` };
  return { ok: true, data: out.data };
}

/** Build interactive `ssh -t ...` argv for opening a remote SSH terminal directly at `remoteCwd`. */
export function buildInteractiveSshTerminalArgs(
  machine: RemoteMachineRow,
  remoteCwd: string
): string[] {
  const host = validateSshHost(machine.sshHost);
  const base = buildSshBaseArgs(machine).filter((arg, idx, arr) => {
    if (arg === 'BatchMode=yes') return false;
    if (arg === '-o' && arr[idx + 1] === 'BatchMode=yes') return false;
    return true;
  });
  const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const target = (remoteCwd || machine.defaultCwd || '~').trim() || '~';
  const cdCmd = target === '~'
    ? 'cd ~'
    : target.startsWith('~/')
      ? `cd ~/${sq(target.slice(2))}`
      : `cd ${sq(target)}`;
  const remoteCmd = `${cdCmd} && exec "\${SHELL:-/bin/sh}" -l`;
  return ['-t', ...base, host, remoteCmd];
}
