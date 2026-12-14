#!/usr/bin/env node
'use strict';
/**
 * md-cli.cjs — Local CLI channel client for Munder Difflin Super-Agent.
 *
 * Subcommands:
 *   md-cli send   [--thread <id>] [--sender <name>] <message...>
 *   md-cli thread [--thread <id>]
 *   md-cli status
 *
 * Uses MD_WORK_ENDPOINT + MD_WORK_TOKEN (or --endpoint / --token).
 */
const http = require('node:http');

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=');
      if (eq > 0) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1);
      } else {
        const key = cur.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = 'true';
        }
      }
    } else {
      positional.push(cur);
    }
  }
  return { flags, positional };
}

function requestJson(endpoint, method, pathname, token, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, endpoint);
    const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {})
        },
        timeout: 15_000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { raw }; }
          if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) resolve(parsed);
          else reject(new Error(`HTTP ${res.statusCode}: ${raw}`));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('md-cli request timed out')));
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);
  const endpoint = flags.endpoint || process.env.MD_WORK_ENDPOINT || '';
  const token = flags.token || process.env.MD_WORK_TOKEN || '';
  if (!endpoint || !token) {
    console.error('MD_WORK_ENDPOINT and MD_WORK_TOKEN are required (or pass --endpoint / --token)');
    process.exit(2);
  }

  if (cmd === 'status') {
    const res = await requestJson(endpoint, 'GET', '/work/status', token);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'send') {
    const text = positional.join(' ').trim();
    if (!text) {
      console.error('Usage: md-cli send [--thread <id>] <message>');
      process.exit(2);
    }
    const res = await requestJson(endpoint, 'POST', '/cli/send', token, {
      thread: flags.thread || 'cli-default',
      sender: flags.sender || 'cli',
      text,
      immediate: flags.immediate !== 'false'
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'thread') {
    const thread = encodeURIComponent(flags.thread || 'cli-default');
    const res = await requestJson(endpoint, 'GET', `/cli/thread?thread=${thread}`, token);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.error('Unknown command. Supported: send, thread, status');
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
