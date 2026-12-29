// AIおかん：宿題の写真をAIにチェックしてもらう係（Cloudflare Workers）
//
// - APIキーは Cloudflare の「Variables and Secrets」に ANTHROPIC_API_KEY（シークレット）として入れる。ここには書かない
// - AIへの指示文はこの中で作る。アプリから送れるのは「写真」と「おかんの話し方」だけなので、ほかの用途には使えない
// - 1日に使える回数を、スマホ1台・回線・全員の合計で数えて止める（回数は wrangler.toml で変えられる）
// - 写真は AI に渡すだけで、どこにも保存しない

import { DurableObject } from 'cloudflare:workers';

const MAX_IMAGE_CHARS = 2_000_000; // base64で約1.5MBまで
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const STRICT = {
  gentle: 'やさしい（とにかくあたたかく）',
  normal: 'ふつう（あたたかく、少しはげます）',
  sparta: 'スパルタ（きびしめだけど愛がある。けなさない）'
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = okOrigin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
    const ready = !!env.ANTHROPIC_API_KEY && env.PAUSED !== '1';

    if (request.method === 'OPTIONS') {
      if (!okOrigin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
    }

    // ブラウザで開いたときの確認ページ
    if (request.method === 'GET' && url.pathname === '/') {
      const key = env.ANTHROPIC_API_KEY ? '入っています ✅' : 'まだ入っていません';
      const body = `AIおかんのAPIは動いています。\nAPIキー: ${key}\n${env.PAUSED === '1' ? '今はAIを止めています。\n' : ''}`;
      return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ready }, 200, cors);
    }

    if (request.method === 'POST' && url.pathname === '/check') {
      if (!okOrigin) return json({ error: 'origin' }, 403, cors);
      if (!ready) return json({ error: 'not_ready' }, 503, cors);

      let input;
      try { input = JSON.parse(await request.text()); } catch (e) { return json({ error: 'bad_request' }, 400, cors); }
      const image = typeof input.image === 'string' ? input.image : '';
      const type = IMAGE_TYPES.includes(input.type) ? input.type : 'image/jpeg';
      const device = typeof input.device === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(input.device) ? input.device : '';
      if (!image || image.length > MAX_IMAGE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(image) || !device) {
        return json({ error: 'bad_request' }, 400, cors);
      }

      // 回数チェック（日本時間の1日ごと）
      const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const ipKey = await sha(ip + '|' + day); // 回線の住所はそのまま残さない
      const limits = { device: num(env.LIMIT_DEVICE, 15), ip: num(env.LIMIT_IP, 40), total: num(env.LIMIT_TOTAL, 300) };
      const counter = env.COUNTER.get(env.COUNTER.idFromName(day));
      const over = await counter.take(device, ipKey, limits);
      if (over) return json({ error: 'limit', which: over }, 429, cors);

      const prompt = buildPrompt(input.dialect === 'kan', STRICT[input.strict] || STRICT.normal);
      let res;
      try {
        res = await fetch((env.API_BASE || 'https://api.anthropic.com') + '/v1/messages', {
          method: 'POST',
          headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({
            model: env.MODEL || 'claude-haiku-5-5',
            max_tokens: 300,
            messages: [{ role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: type, data: image } },
              { type: 'text', text: prompt }
            ] }]
          }),
          signal: AbortSignal.timeout(22000)
        });
      } catch (e) {
        return json({ error: 'upstream' }, 502, cors);
      }
      if (!res.ok) {
        // 残高がない・キーがちがう、などはログに出す（中身の写真は出さない）
        let detail = '';
        try { const j = await res.json(); detail = (j && j.error && j.error.message) || ''; } catch (e) {}
        console.log('anthropic error', res.status, detail.slice(0, 200));
        return json({ error: 'upstream', status: res.status }, 502, cors);
      }
      let text = '';
      try {
        const j = await res.json();
        text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      } catch (e) {}
      const out = parseAnswer(text);
      if (!out) return json({ error: 'bad_answer' }, 502, cors);
      return json(out, 200, cors);
    }

    return json({ error: 'not_found' }, 404, cors);
  }
};

// 1日ごとに1つ。スマホ・回線・全員の合計の回数を数える
export class Counter extends DurableObject {
  async take(device, ipKey, limits) {
    const s = this.ctx.storage;
    const got = await s.get(['total', 'd:' + device, 'i:' + ipKey]);
    const total = got.get('total') || 0, d = got.get('d:' + device) || 0, i = got.get('i:' + ipKey) || 0;
    if (total >= limits.total) return 'total';
    if (d >= limits.device) return 'device';
    if (i >= limits.ip) return 'ip';
    await s.put({ total: total + 1, ['d:' + device]: d + 1, ['i:' + ipKey]: i + 1 });
    if (!(await s.getAlarm())) await s.setAlarm(Date.now() + 3 * 24 * 3600 * 1000); // 3日たったら消す
    return null;
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

function buildPrompt(kan, strict) {
  return [
    'あなたは小学生向けの宿題アプリ「AIおかん」のおかん役です。子どもが「宿題が終わった」と言って写真を送ってきました。',
    'まず、写真に小学生の宿題が写っているかを判定してください。',
    '- 宿題に入るもの: ノート、プリント、ドリル、ワークシート、問題集、漢字や計算を書いた紙、音読カード、日記、作文、絵日記、工作',
    '- 宿題に入らないもの: レシート、チラシ、手紙、お知らせのプリント、本や教科書の表紙だけ、何も書いていない紙、机や部屋、ゲームやテレビの画面、人や動物、食べ物',
    '宿題が写っているときだけ、おかんとしてひとことほめてください。',
    `話し方: ${kan ? '関西弁で話すおかん' : '標準語で話すお母さん'}`,
    `きびしさ: ${strict}`,
    'ほめるときのルール:',
    '- 写真に写っている宿題を見て、がんばりが分かるところを1つ、具体的にほめる（例: 字がていねい、たくさん書いた、式や図を書いている、消しゴムで直したあとがある）',
    '- 答えが正しいかどうかは判定しない。まちがいの指摘や添削はしない',
    '- 写真に名前や学校名が写っていても、書かない',
    '- 人の顔や体、部屋のようすには触れない',
    '- 小学校高学年が読める言葉で、2文以内、70文字くらいまで。絵文字やかぎかっこは使わない',
    '返事はJSONだけ。ほかの文は書かない: {"homework": true または false, "praise": "ほめる言葉（宿題でないときは空の文字）"}'
  ].join('\n');
}

function parseAnswer(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch (e) { return null; }
  if (!j || typeof j.homework !== 'boolean') return null;
  const praise = j.homework ? String(j.praise || '').trim().replace(/^[「『"]+|[」』"]+$/g, '').slice(0, 140) : '';
  return { homework: j.homework, praise };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function num(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; }
async function sha(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}
