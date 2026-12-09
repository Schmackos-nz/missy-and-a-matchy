// Missy and a Matchy feedback relay.
// The game posts {kind, text, name, ctx} here. This worker holds the secrets the page must
// never carry (the Discord webhook URL and a GitHub token), posts the report to Discord,
// and files it as a GitHub issue so it can be read later with `gh issue list`.
//
// Secrets (set by the deploy workflow from repo secrets): DISCORD_WEBHOOK_URL, GH_ISSUES_TOKEN.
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
          username: 'Missy and a Matchy',
          allowed_mentions: { parse: [] }, // tester text can never ping @everyone
          embeds: [{ title: `${K.emoji} ${K.label} from ${name}`, description: text, color: K.color, fields, footer: { text: clip(ctx.ua, 120) }, timestamp: new Date().toISOString() }],
        }),
      }).catch(() => null);
      out.discord = !!(r && r.ok);
    }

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
    }

    const ok = out.discord || out.github;
    return json({ ok, ...out }, ok ? 200 : 502);
  },
};
