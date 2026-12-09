// Dude Match My Jar feedback relay (formerly Missy and a Matchy).
// The game posts {kind, text, name, ctx} here. This worker holds the secrets the page must
// never carry (the Discord webhook URL and a GitHub token), posts the report to Discord,
// and files it as a GitHub issue so it can be read later with `gh issue list`.
//
// It is also a Discord bot: every minute (cron) it reads the feedback channel, and anything a
// person types there (not webhook posts, not bots) becomes a GitHub issue too. A reply to a report
// becomes a comment on that report's issue. Start a message with // to just chat.
//
// Secrets (set by the deploy workflow from repo secrets): DISCORD_WEBHOOK_URL, GH_ISSUES_TOKEN,
// and for the bot DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID.
// Vars (wrangler.toml): GH_REPO, ALLOWED_ORIGINS.

const KINDS = { bug: { label: 'Bug', emoji: '🐞', color: 0xff5a4e }, idea: { label: 'Idea', emoji: '💡', color: 0xffc23a } };
const hits = new Map(); // per-isolate rate limit: a soft brake, not a wall

const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, n);

export default {
  async fetch(req, env) {
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ ok: false, error: 'POST a report here' }, 405);
    if (!allowed.includes(origin)) return json({ ok: false, error: 'origin not allowed' }, 403);

    // friends: /p/<op>, handled by the one Friends Durable Object that holds every player
    const path = new URL(req.url).pathname;
    if (path.startsWith('/p/')) {
      const ip = req.headers.get('CF-Connecting-IP') || 'unknown', now = Date.now(), k = 'p:' + ip;
      const recent = (hits.get(k) || []).filter(t => now - t < 60_000);
      if (recent.length >= 60) return json({ ok: false, error: 'slow down' }, 429);
      recent.push(now); hits.set(k, recent);
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
      if (!env.FRIENDS) return json({ ok: false, error: 'friends are not set up' }, 503);
      const stub = env.FRIENDS.get(env.FRIENDS.idFromName('all'));
      const r = await stub.fetch('https://friends/' + path.slice(3), { method: 'POST', body: JSON.stringify(body) });
      return new Response(await r.text(), { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    const ip = req.headers.get('CF-Connecting-IP') || 'unknown', now = Date.now();
    const recent = (hits.get(ip) || []).filter(t => now - t < 60_000);
    if (recent.length >= 5) return json({ ok: false, error: 'slow down' }, 429);
    recent.push(now); hits.set(ip, recent);

    let b;
    try { b = await req.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
    if (b.website) return json({ ok: true }); // honeypot: a bot filled the hidden field
    const kind = KINDS[b.kind] ? b.kind : 'bug';
    const text = clip(b.text, 2000).trim();
    if (text.length < 3) return json({ ok: false, error: 'empty' }, 400);
    const name = clip(b.name, 40).trim() || 'anonymous';
    const ctx = {};
    for (const [k, v] of Object.entries(b.ctx && typeof b.ctx === 'object' ? b.ctx : {}).slice(0, 16)) ctx[clip(k, 20)] = clip(v, 160);
    const K = KINDS[kind];
    const where = ctx.level !== undefined ? (ctx.level === 'tutorial' ? 'Tutorial' : `Level ${ctx.level}`) : 'Menus';

    const out = { discord: false, github: false };
    let issueUrl = '';

    if (env.GH_ISSUES_TOKEN && env.GH_REPO) {
      const body = [
        text,
        '',
        `**From:** ${name}  `,
        `**Where:** ${where}`,
        '',
        '<details><summary>Context</summary>',
        '',
        '```json',
        JSON.stringify(ctx, null, 2),
        '```',
        '</details>',
        '',
        '_Sent from the in-game feedback form._',
      ].join('\n');
      const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.GH_ISSUES_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'missy-feedback', 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `[${K.label}] ${text.split('\n')[0].slice(0, 70)}`, body, labels: ['playtest', kind] }),
      }).catch(() => null);
      out.github = !!(r && r.ok);
      if (out.github) issueUrl = (await r.json().catch(() => ({}))).html_url || '';
    }


    if (env.DISCORD_WEBHOOK_URL) {
      const fields = [
        { name: 'Where', value: where, inline: true },
        ...(ctx.moves !== undefined ? [{ name: 'Moves', value: `${ctx.moves}/${ctx.limit} (par ${ctx.par})`, inline: true }, { name: 'Sets', value: String(ctx.sets), inline: true }] : []),
        { name: 'Screen', value: `${ctx.screen || '?'} · ${ctx.theme || '?'}`, inline: true },
        { name: 'Build', value: String(ctx.build || '?'), inline: true },
      ];
      const r = await fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'Dude Match My Jar',
          allowed_mentions: { parse: [] }, // tester text can never ping @everyone
          embeds: [{ title: `${K.emoji} ${K.label} from ${name}`, ...(issueUrl ? { url: issueUrl } : {}), description: text, color: K.color, fields, footer: { text: clip(ctx.ua, 120) }, timestamp: new Date().toISOString() }],
        }),
      }).catch(() => null);
      out.discord = !!(r && r.ok);
    }

    const ok = out.discord || out.github;
    return json({ ok, ...out }, ok ? 200 : 502);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(listen(env));
  },
};

/* ---------- Discord bot: the feedback channel's own messages ---------- */
const DAPI = 'https://discord.com/api/v10';
const DONE = '%E2%9C%85'; // ✅, the bot's mark that a message has been logged
const NOPING = { parse: [], replied_user: false };
const BUGGY = /\b(bug|broke|broken|crash|crashed|stuck|freez|glitch|error|wrong|doesn'?t|does not|can'?t|cannot|won'?t|not work|missing|lag)/i;

async function listen(env) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_CHANNEL_ID || !env.GH_ISSUES_TOKEN || !env.GH_REPO) return { skipped: true };
  const ch = env.DISCORD_CHANNEL_ID;
  const dc = (path, opt = {}) => fetch(DAPI + path, { ...opt, headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'User-Agent': 'DiscordBot (https://github.com/' + env.GH_REPO + ', 1)', 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  const gh = (path, body) => fetch(`https://api.github.com/repos/${env.GH_REPO}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${env.GH_ISSUES_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'missy-feedback', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const r = await dc(`/channels/${ch}/messages?limit=50`);
  if (!r.ok) return { error: 'read ' + r.status };
  const msgs = (await r.json()).reverse(); // oldest first

  // Which issue each message belongs to: form reports carry their issue link, and the bot's own
  // replies name the issue they logged.
  const issueOf = new Map();
  const num = t => { const m = /\/issues\/(\d+)/.exec(t || ''); return m ? +m[1] : 0 };
  for (const m of msgs) {
    if (m.webhook_id && num(m.embeds?.[0]?.url)) issueOf.set(m.id, num(m.embeds[0].url));
    if (m.author?.bot && !m.webhook_id && m.message_reference?.message_id && num(m.content)) issueOf.set(m.message_reference.message_id, num(m.content));
  }
  const refIssue = m => {
    const ref = m.referenced_message;
    if (!ref) return 0;
    return issueOf.get(ref.id) || (ref.webhook_id ? num(ref.embeds?.[0]?.url) : 0);
  };

  let guild = '', handled = 0;
  const link = m => `https://discord.com/channels/${guild || '@me'}/${ch}/${m.id}`;
  for (const m of msgs) {
    if (handled >= 8) break; // stay well inside the per-run request budget; the rest wait a minute
    if (m.webhook_id || m.author?.bot || (m.type !== 0 && m.type !== 19)) continue;
    if (issueOf.has(m.id) || m.reactions?.some(x => x.me && x.emoji?.name === '✅')) continue;
    const text = clip(m.content, 2000).trim();
    const files = (m.attachments || []).map(a => `- [${clip(a.filename, 80)}](${a.url})`);
    if (text.startsWith('//') || (text.length < 3 && !files.length)) continue;
    if (!guild) guild = (await (await dc(`/channels/${ch}`)).json().catch(() => ({}))).guild_id || '';
    const who = clip(m.author?.global_name || m.author?.username, 40) || 'someone';
    const body = [text || '_(no text)_', ...(files.length ? ['', ...files] : []), '', `**From:** ${who} on Discord · [message](${link(m)})`].join('\n');
    const n = refIssue(m);
    handled++;
    if (n) {
      const c = await gh(`/issues/${n}/comments`, { body });
      if (c.ok) await dc(`/channels/${ch}/messages/${m.id}/reactions/${DONE}/@me`, { method: 'PUT' });
      continue;
    }
    const kind = BUGGY.test(text) ? 'bug' : 'idea', K = KINDS[kind];
    const title = `[${K.label}] ${(text || files[0] || 'Discord message').split('\n')[0].slice(0, 70)}`;
    const i = await gh('/issues', { title, body: body + '\n\n_Sent in the Discord feedback channel._', labels: ['playtest', kind, 'discord'] });
    if (!i.ok) continue; // try again next minute
    const issue = await i.json().catch(() => ({}));
    await dc(`/channels/${ch}/messages`, { method: 'POST', body: JSON.stringify({ content: `${K.emoji} Logged as ${K.label.toLowerCase()} #${issue.number}: <${issue.html_url}>`, message_reference: { message_id: m.id, fail_if_not_exists: false }, allowed_mentions: NOPING }) });
    await dc(`/channels/${ch}/messages/${m.id}/reactions/${DONE}/@me`, { method: 'PUT' });
  }
  return { handled };
}

export { listen };


/* ---------- friends ---------- */
// One Durable Object with SQLite holds every player. A player is a secret id kept on their device
// (pid, never sent back to anyone else) and a public friend code they share. Adding a code makes
// two players friends both ways. The page sends its level and stars whenever they change.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PID = /^[A-Za-z0-9]{24}$/;
const MAX_FRIENDS = 100;
const cleanName = v => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
const cleanCode = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

export function friendsApi(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS players (pid TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, level INTEGER, stars INTEGER, updated INTEGER)');
  sql.exec('CREATE TABLE IF NOT EXISTS friends (a TEXT, b TEXT, PRIMARY KEY (a, b))');
  const one = (q, ...a) => sql.exec(q, ...a).toArray()[0];
  const me = pid => one('SELECT pid, code, name, level, stars FROM players WHERE pid = ?', pid);
  const pub = p => ({ code: p.code, name: p.name, level: p.level, stars: p.stars, updated: p.updated });
  const newCode = () => {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
      if (!one('SELECT 1 AS x FROM players WHERE code = ?', c)) return c;
    }
  };
  return function handle(op, b) {
    if (!PID.test(String(b.pid || ''))) return [400, { ok: false, error: 'bad id' }];
    const pid = b.pid, now = Date.now();
    if (op === 'sync') {
      const name = cleanName(b.name) || 'Player', level = Math.max(1, Math.min(100000, b.level | 0)), stars = Math.max(0, Math.min(1000000, b.stars | 0));
      const p = me(pid);
      if (p) sql.exec('UPDATE players SET name = ?, level = ?, stars = ?, updated = ? WHERE pid = ?', name, level, stars, now, pid);
      else sql.exec('INSERT INTO players (pid, code, name, level, stars, updated) VALUES (?, ?, ?, ?, ?, ?)', pid, newCode(), name, level, stars, now);
      return [200, { ok: true, code: me(pid).code }];
    }
    const p = me(pid);
    if (!p) return [404, { ok: false, error: 'sync first' }];
    if (op === 'add') {
      const code = cleanCode(b.code);
      const f = code.length === 6 && one('SELECT pid, code, name, level, stars, updated FROM players WHERE code = ?', code);
      if (!f) return [404, { ok: false, error: 'No player has that code' }];
      if (f.pid === pid) return [400, { ok: false, error: "That's your own code" }];
      if ((one('SELECT COUNT(*) AS n FROM friends WHERE a = ?', pid).n) >= MAX_FRIENDS) return [400, { ok: false, error: 'Your friends list is full' }];
      sql.exec('INSERT OR IGNORE INTO friends (a, b) VALUES (?, ?)', pid, f.pid);
      sql.exec('INSERT OR IGNORE INTO friends (a, b) VALUES (?, ?)', f.pid, pid);
      return [200, { ok: true, friend: pub(f) }];
    }
    if (op === 'list') {
      const rows = sql.exec('SELECT p.code, p.name, p.level, p.stars, p.updated FROM friends f JOIN players p ON p.pid = f.b WHERE f.a = ? ORDER BY p.level DESC, p.name', pid).toArray();
      return [200, { ok: true, code: p.code, friends: rows.map(pub) }];
    }
    if (op === 'remove') {
      const f = one('SELECT pid FROM players WHERE code = ?', cleanCode(b.code));
      if (f) { sql.exec('DELETE FROM friends WHERE a = ? AND b = ?', pid, f.pid); sql.exec('DELETE FROM friends WHERE a = ? AND b = ?', f.pid, pid); }
      return [200, { ok: true }];
    }
    return [404, { ok: false, error: 'unknown' }];
  };
}

export class Friends {
  constructor(state) { this.handle = friendsApi(state.storage.sql); }
  async fetch(req) {
    let b;
    try { b = await req.json(); } catch { b = {}; }
    const [status, body] = this.handle(new URL(req.url).pathname.slice(1), b && typeof b === 'object' ? b : {});
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }
}
