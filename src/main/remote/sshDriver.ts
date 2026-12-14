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
  /** Optional CLI flag injected before the materialized file path (e.g. `-e` for omp, `--settings` for claude). */
  argFlag?: string;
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
  const args: string[] = [];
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

/** Compact remote Node launcher executed via `node -e <script> <base64Payload>`.
 *  Zero shell escaping hazards for multi-line prompts, quotes, or Windows/POSIX paths. */
const REMOTE_SSH_LAUNCHER = [
  'const fs=require("fs"),os=require("os"),path=require("path"),cp=require("child_process");',
  'const cfg=JSON.parse(Buffer.from(process.argv[1],"base64").toString("utf8"));',
  'const safeId=String(cfg.agentId||"agent").replace(/[^A-Za-z0-9._-]/g,"-");',
  'const dir=path.join(os.homedir(),".munder-remote",safeId);',
  'fs.mkdirSync(dir,{recursive:true});',
  'const mdWork=path.join(dir,"md-work.cjs");',
  'if(cfg.mdWorkSource)fs.writeFileSync(mdWork,cfg.mdWorkSource,"utf8");',
  'const extra=[];',
  'for(const hf of(cfg.hookFiles||[])){',
  'const dest=path.join(dir,path.basename(hf.relPath));',
  'const txt=hf.content.replace(/\\{\\{MD_WORK_CLI\\}\\}/g,mdWork.replace(/\\\\/g,"/")).replace(/\\{\\{NODE_BIN\\}\\}/g,process.execPath.replace(/\\\\/g,"/"));',
  'fs.writeFileSync(dest,txt,"utf8");',
  'if(hf.argFlag)extra.push(hf.argFlag,dest);',
  '}',
  'let cwd=String(cfg.remoteCwd||"~");',
  'if(cwd==="~")cwd=os.homedir();else if(cwd.startsWith("~/")||cwd.startsWith("~\\\\"))cwd=path.join(os.homedir(),cwd.slice(2));',
  'if(!fs.existsSync(cwd)){console.error("[munder-remote] remote cwd does not exist: "+cwd);process.exit(1);}',
  'const noProxy=[process.env.NO_PROXY||process.env.no_proxy||"","127.0.0.1","localhost","::1"].filter(Boolean).join(",");',
  'const env={...process.env,...(cfg.env||{}),MD_WORK_ENDPOINT:cfg.workEndpoint,MD_WORK_TOKEN:cfg.workToken,MD_WORK_CLI:mdWork,MD_WORKER_ID:cfg.agentId,AGENT_ID:cfg.agentId,NO_PROXY:noProxy,no_proxy:noProxy};',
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
    : `export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.volta/bin"; ${nodeRun}`;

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
  'const extra=process.platform==="win32"?[path.join(process.env.APPDATA||"","npm"),path.join(process.env.LOCALAPPDATA||"","Tern","omp","bin"),path.join(process.env.LOCALAPPDATA||"","agy","bin"),path.join(home,".bun","bin"),path.join(home,".local","bin")]:["/opt/homebrew/bin","/usr/local/bin",path.join(home,".local","bin"),path.join(home,".bun","bin"),path.join(home,".volta","bin")];',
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
    : `export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin"; node -e "eval(Buffer.from('${scriptB64}','base64').toString('utf8'))"`;
  const args = [
    '-o', 'BatchMode=yes',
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
    : `export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin"; ${nodeRun}`;
  const args = [
    '-o', 'BatchMode=yes',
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
