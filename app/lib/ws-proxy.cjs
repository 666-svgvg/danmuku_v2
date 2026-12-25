'use strict';
// WebSocket connections use the same environment proxy as bili.js HTTPS requests.
// ws does not read HTTPS_PROXY by itself; it needs an explicit `agent` option.
const { HttpsProxyAgent } = require('https-proxy-agent');

function envProxyUrl(env) {
  const e = env || process.env;
  return String(e.HTTPS_PROXY || e.https_proxy || e.HTTP_PROXY || e.http_proxy || '').trim();
}

function noProxyMatch(hostname, noProxy) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  for (const item of String(noProxy || '').split(',')) {
    let rule = item.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    // Keep the common host / .domain / host:port forms. This production env only
    // needs 127.0.0.1,localhost, but matching a suffix like curl does is harmless.
    if (rule.startsWith('[')) {
      const end = rule.indexOf(']');
      if (end > 0) rule = rule.slice(0, end + 1);
    } else if (rule.indexOf(':') === rule.lastIndexOf(':') && rule.includes(':')) {
      rule = rule.slice(0, rule.indexOf(':'));
    }
    rule = rule.replace(/^\.+/, '').replace(/\.$/, '');
    if (!rule) continue;
    if (host === rule) return true;
    if (host.endsWith('.' + rule)) return true;
  }
  return false;
}

function wsProxyAgentForUrl(url, env) {
  const e = env || process.env;
  if (!/^wss:/i.test(String(url || ''))) return null;
  const proxy = envProxyUrl(e);
  if (!proxy) return null;
  let target;
  try { target = new URL(url); } catch (_) { return null; }
  if (noProxyMatch(target.hostname, e.NO_PROXY || e.no_proxy || '')) return null;
  return new HttpsProxyAgent(proxy);
}

module.exports = { envProxyUrl, noProxyMatch, wsProxyAgentForUrl };
